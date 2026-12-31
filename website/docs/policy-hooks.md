---
title: Policy hook rules
description: Look up protected actions, policy warnings, defaults, and hook coverage across harnesses.
---

The policy hook checks supported tool calls before execution. Protected actions can be refused. Monitored rules can warn and keep the call in the harness's normal permission flow. Defaults offer guidance, supply values where supported, and record overrides. A call can record an advisory and still fail a separate protected check.

## Tool checks and approval {#tool-checks}

| Check | Behavior |
| --- | --- |
| Git and trusted files | Local branch selection is a default. The hook blocks recognized protected pushes, force pushes, destructive resets, and writes to installed policy, hook configuration, grant state, or credentials. Forge branch protections and native permissions cover operations outside recognizable hook inputs. |
| Reviewer scope and approval | Native reviewer settings govern file, tool, and network access. The hook keeps its covered edit, shell, and dispatch checks active, including isolation checks for read-only roles. L3 and configured approval-required tiers still need task-specific approval. Cite it in the brief with `L3 approval: <link to the approval>`. |
| Private data and continuity | Scoped secret prompts, environment links, private browser profiles and grants, share credentials and destinations, and registered one-shot job admission retain their safeguards. Worker sends that could cancel a Manager's pending question require queue mode. The Antigravity question guard applies while affected background work is active. |
| Scheduling | Enrolled Claude, Codex, and Antigravity Managers can schedule time-based work in their current T3 project and thread. The hook checks stored destinations and visible duplicates, and uses T3's run projection to check for overlapping manual runs and scheduling from scheduled turns. Workers and unknown callers cannot create schedules, wakeups, or persistent automation. Read-only Workers can list tasks. |
| Usage and workload | GitHub wait patterns and Manager turn counts can warn. The advisory count is five work calls for Claude and enrolled Codex Managers and eight for Antigravity Managers. Model inheritance, persistent automation, and schedule and launch usage produce monitoring signals. Use actual usage for cost and capacity decisions. |
| Routine work | Edits, shell writes, model/provider and effort preferences, T3 read bounds, routing, and footer format are defaults. Routine Manager work needs only the harness's own permissions. T3 validates its tool inputs. The Stop hook can remind a Manager to keep a WB_MSG footer in a send. |

The shell checks recognize common command forms. Use native sandboxing, reviewed tool permissions, and forge protections for commands and tools outside the hook's coverage. [Troubleshoot a denial](./troubleshooting.md#denials)

For POSIX heredocs, the hook treats recognized `cat`, Codex, and `gh pr create --body-file -` input as data and checks scripts fed to shell interpreters. It also checks substitutions in unquoted heredocs and commands after the closing delimiter. Git checks use local metadata. An earlier command that can change the working directory, refs, or tracking configuration can leave a later push or reset unresolved. A named fetch with the conventional remote-tracking refspec preserves the checked-out branch check for `git reset --mixed HEAD`. For a push, an explicit remote and destination can resolve the ambiguity when the hook can still verify the remote configuration.

The hook checks each recognized Codex invocation in a shell call and each thread in a T3 batch. Approval for a protected model belongs in that invocation's brief or that thread's prompt. When a T3 launch inherits its model, the hook checks the caller's recorded model.

An eligible Worker can request a fresh incognito tab for a public URL. Later preview calls require a verified browser assignment because implicit tab selection can fall back to another session's tab. An enrolled Manager can browse within the session's native permissions, subject to the private-profile checks.

## Restrict one workspace with YAML {#declarative-guard}

The `guard` command requires AWB 0.6.0 or later. Use it for a session dedicated to structured file operations. It matches **every tool** and blocks unsupported calls, including shell commands, delegation and MCP tools. Keep it local to that session or checkout.

Suppose a writer maintains public documentation. Save this policy outside the checkout as `~/agents.yml`. Run the commands from the checkout root with an existing `docs/` directory.

```yaml
resources:
  pages: { type: filesystem.file, root: $task.workspace, path: 'docs/**' }
  private: { type: filesystem.file, root: $task.workspace, path: 'docs/private/**' }
agents:
  writer:
    can:
      - { action: read, resource: pages }
      - { action: write, resource: pages }
    deny:
      - { action: write, resource: private }
```

```sh
awb policy check ~/agents.yml
awb policy guard claude writer "$PWD" ~/agents.yml
```

The writer can update `docs/start.md`. A batch that also changes `docs/private/notes.md` is refused in full. Creating missing directories would require a separate `create` grant for `filesystem.directory`. The example permits reading private pages.

1. Inspect the draft. Each Worker entry in `runs` shows the role's complete choice or the default, with option names only. A null entry means no run was configured. The Manager retains its current model. Checking a draft never launches a Worker. Optional restriction files after the base file can narrow roles. The combined size limit is 1 MiB.
2. Review the generated JSON. It pins the compiled policy digest, role, workspace, file paths and installed executable path. Use a stable installation. Add only its `PreToolUse` entry alongside existing hooks in a configuration the agent cannot modify. Keep native permissions and [Codex trust checks](./troubleshooting.md#codex-trust) in place.
3. On a missing file or changed policy digest, the guard blocks calls. Restore the pinned policy or review and regenerate the entry. Remove only that entry to return to the previous hooks.

| Unix harness | Structured calls the filter understands |
| --- | --- |
| `claude` | File reads, writes, edits, multi-edits and notebook edits |
| `codex` | Local `apply_patch` operations, including both ends of a move |
| `antigravity` | File creation, writes, replacements and deletes. An unidentified Worker remains read-only. |

The filter can refuse a request. Only the trusted host can verify an assignment and keep the target isolated through a write. The Linux executor supports Claude `Write` and `Edit`, Codex adds and exact unambiguous updates, and Antigravity `write_to_file` in existing directories. It checks the whole batch before writing. An I/O failure can leave partial changes. Host integration is separate from registering a hook. Windows and Copilot lack this filter.

### Limit the guard to one T3 Worker run {#t3-run-guard}

Suppose a writer and a read-only reviewer use the same model. To reject calls from another run, add this line under `agents.writer` in the example above. Use the actual provider instance and model from T3. For Codex, set `harness: codex` and use `codex` in the command.

```yaml
run: { via: t3, instance: claude, harness: claude, model: claude-sonnet-4-6 }
```

Set `RUN_ID` to the existing Worker's run ID from the host's delegation record. Never take it from a prompt or a patch.

```sh
awb policy guard --t3-run "${RUN_ID:?Set the T3 Worker run ID}" claude writer "$PWD" ~/agents.yml
```

The command prints JSON. It neither starts a Worker nor registers a hook. Once registered, the hook checks T3's local records on each call. The native session must map uniquely to the pinned active Worker run. The parent and child must belong to the same project, and the provider instance and model must match the role. A missing or ambiguous match blocks the call.

After review feedback or an interruption, check the current diff before retrying an edit. If T3 started a new run, verify its assignment and replace the old hook entry with one pinned to the new ID. Keep the reviewer read-only.

A matching run grants no write access. The hook cannot verify the underlying LLM provider (`run.llm_provider`) or `run.options`. The host must verify these settings and maintain isolation and current approval through each write.

## Which settings affect a live call? {#live-settings}

Setup compiles Worker settings into `workers.json`. The hook reads that bundle for checks such as Worker tiers and inbox routing. Setting `policy.manager_turn_cap_mode` to `block` in an older configuration still produces a warning when the count exceeds the limit. The Stop hook ignores `policy.stop_classifier`.

The table describes checks before a tool runs. A hook block can stop a covered call. An allow or advisory leaves the call subject to native permissions. Check the tool or service result to verify delivery, scheduling, or a file change.

AWB 0.6.0 predates live typed enforcement, the `inbox-delivery` check, and the agent policy import for polling advice. [Check your installed version and rule catalog](./workers-config.md#typed-rule-rollout) before using these features.

| Capability | Configurable | Evaluable | Enforced | Auditable |
| --- | --- | --- | --- | --- |
| Built-in inbox delivery check | Fixed | Hook checks the destination address and delivery mode | Blocks covered sends and queue delivery changes if the address or mode cannot be verified, including in preview | Blocks use `inbox-delivery` |
| Typed `inbox.send` rules | User rules and repository restrictions | `awb rules test` with typed facts | In `enforce` mode for covered T3 text and attachment sends, queue edits, and promotions to steer | Live blocks use `configured-rule` |
| Typed `schedule.write` rules | User rules and repository restrictions | `awb rules test` with typed facts | In `enforce` mode for covered schedule writes | Live blocks use `configured-rule` |
| Typed `agent.tool.invoke` rules | User rules and repository restrictions | `awb rules test` with typed facts | In `enforce` mode for supported tool invocations seen by Claude, Codex, and Antigravity hooks | Live blocks use `configured-rule` |
| Shipped Chief inbox advice | Base inbox settings | Hook checks message and routing facts | Advice stays advisory. The existing queue, sender, and failover checks apply. | Advisory and block records, plus the required failover receipt |
| GitHub polling advice | `rules.github-polling` in the [operator's agent policy](./workers-config.md#team-policy) | Shell hook checks recognized GitHub waits and polling | Advisory only | Advisory rule records when enabled and triggered |
| Workspace guard | Separately pinned `agents.yml` and hook entry | `awb policy check` validates the draft. The guard checks structured file requests. | The registered guard blocks unsupported or disallowed calls | `guard_revision` and `declarative-guard` on refusals |

Typed rules can add restrictions to an ordinary hook call. The installed [rule mode](./workers-config.md#typed-rule-rollout) controls when they take effect. The workspace guard keeps its own pin until the registration is regenerated. It refuses unrecognized calls, shell commands, MCP calls, and dispatch in a session using that filter.

With these inbox checks installed, built-in routing and queue requirements also cover attachments, queue edits and promotions in preview mode. Attachment sends use automatic delivery, so a queue-only destination rejects them. An edit stays queued. Promoting a message requests immediate steering and provides no message text to inspect. Only text sends support a rewritten input. An interrupted installation blocks queue changes while allowing list and read requests.

## Set a default for an assigned role {#role-defaults}

A documentation writer needs to read source files to check examples. The host already limits the assignment to one project. To let the writer read files throughout that assignment, edit only documentation, and leave private notes alone, use this base policy.

```yaml
resources:
  pages: { type: filesystem.file, root: $task.workspace, path: 'docs/**' }
  private: { type: filesystem.file, root: $task.workspace, path: 'docs/private/**' }
agents:
  writer:
    defaults:
      - { resource: filesystem.file, action: read, effect: allow }
    can:
      - { resource: pages, action: write }
    deny:
      - { resource: private, action: read }
      - { resource: private, action: write }
```

With a verified assignment that covers these operations, the writer can read `src/api.rs` and edit `docs/api.md`. It cannot edit `src/api.rs` or read `docs/private/notes.md`.

In `defaults`, `resource` names an exact resource type. In `can` and `deny`, it names a selection such as `pages`. The base default applies only if the role has no `can` entry for that resource type and action. For example, adding `read` on `pages` limits reads to those pages, even with the default above. Each grant still requires all its conditions. Unlisted pairs default to `deny`. Explicit denials, including inherited ones, always win.

A restriction layer can set a category to `deny` to block it even when a grant matches. It cannot add an allow default. Delegation always requires an explicit grant. The host must still enforce the assignment and native permissions.

**Using only `awb policy guard`?** The workspace filter cannot authenticate an assignment. It requires an explicit `can` entry for reads too. With the example above, it refuses the source read.

## Registered job admission {#job-admission}

On a host with jobs registered in `policy.one_shot_jobs`, the hook can block a recognized direct `systemd-run` call. An eligible T3 Worker can run an unexpired job registered for that host and parent thread using a standalone foreground `agent-workbench ops run-once <job-id>` call. The runner uses the registered command, applies its CPU quota and timeout, and applies thermal checks on hosts configured for them.

Follow your team's host placement and resource rules independently. Before heavy work near a live service or a bulk transfer between hosts, check the network path, including any shared relays, and which services could be affected. Use host and network controls for general shell and transfer limits. The hook checks only the job and tool calls it recognizes.

## Policy event records {#event-records}

The hook appends rule records, including required failover audits, to `agent-workbench/denials/YYYY-MM-DD.jsonl`. It appends invocation records to the sibling `agent-workbench/invocations/YYYY-MM-DD.jsonl`. Both files contain JSON Lines and use the UTC date in `time`. The state root comes from `AGENT_WORKBENCH_STATE_HOME`, then `XDG_STATE_HOME`, then `~/.local/state`.

### `awb-hook/v1` schema

Every hook execution writes one `invocation` row, including a clean pre-tool allow. It also writes `rule` rows for fired advisories, the first hard block, approval uses, and required exception audits. The hook appends rule rows before appending the invocation row from the same execution. Concurrent executions can interleave. Match records across the files by `invocation_id`. CLI commands that print hook registration are outside these streams.

| Required field | Type and meaning |
| --- | --- |
| `schema`, `event_kind` | Strings. Schema is `awb-hook/v1`. Kind is `invocation` or `rule`. |
| `invocation_id` | Random UUID v4 generated once per execution and shared by its rows. |
| `time` | UTC ISO 8601 timestamp with millisecond precision, captured once per execution. |
| `host`, `harness` | Strings from the hook registration. Both use `claude`, `codex`, `antigravity`, `copilot`, or `unknown`. `host` is the legacy name. |
| `machine` | Local OS hostname or `null` if invalid. |
| `lane` | Legacy workspace label derived from the event working directory's basename, lowercased and normalized, up to 64 characters, or `null`. |
| `lane_id` | Verified roster lane ID or `null`. AWB reuses an already loaded roster and requires an exact active owner match on the environment and natively mapped top-level T3 thread. |
| `tool`, `tool_namespace` | Native hook tool name and namespace, each a string or `null`. Hard blocks use the legacy `unknown` tool when the native name is unavailable. Manager cap records use the effective name for recognized routes and the native wrapper for other deferred calls. Namespace is `native`, the server segment of `mcp__<server>__<tool>`, or `t3_code` for recognized T3 aliases and wrappers. Unrecognized MCP forms can have a null namespace. |
| `awb_version` | Installed AWB release string, or `null` if the setup CLI is unavailable. |
| `hook_event` | `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, or `null`. Antigravity and Copilot use `PreToolUse`. |
| `rule` | Stable rule ID, or `null` for invocation rows. Older repository diagnostics can also have a null ID. |
| `group` | `hard`, `monitored`, or `default` on rule rows. `null` on invocation rows. |
| `outcome` | Rule pairs are `hard/block`, `monitored/warn`, `default/override`, and `hard/override` for approvals used at hard gates. Invocation outcomes are `allow`, `block`, `ask`, `observed` (a non-pre-tool hook event), `error`, or `unknown`. An `allow` records the AWB decision at this hook. The native tool can still require permission, fail, or never execute. |
| `origin_id` | Registered ingest origin ID or `null`. The hook currently emits `null`. An ingest service may supply an ID after verifying its registered source binding. |
| `harness_session_id`, `turn_id`, `call_id`, `parent_call_id` | Native IDs, each a string or `null`. The table below lists the exact input fields. |
| `t3_environment_id`, `t3_thread_id`, `t3_run_id` | T3 IDs, each a string or `null`. Check provenance before using any of them to join records. This producer has no call-to-run binding and emits `t3_run_id: null`. |
| `policy_revision` | Lowercase hex SHA-256 of the exact compiled `workers.json` bytes read for policy evaluation. It is `null` when those bytes were unused, unavailable, or could not be parsed as an object. It describes the compiled bundle, including whitespace. |
| `guard_revision` | Pinned policy digest on guarded calls, even if loading the policy fails. A refusal by this filter records `declarative-guard`. |
| `provenance` | Object with a source record for each link listed below. |

| Optional legacy fields | When present |
| --- | --- |
| `role`, `model` | Hard blocks include `role` (`manager`, `worker`, or `unknown`) and a recognized model string or `null`. |
| `decision` | `would-deny` on advisories, `repository-warning` on older repository diagnostics, `exception-used` on the required failover audit, and `approval-used` on approval uses. |
| `decision_ref` | Normalized citation on an `approval-used` row. `null` means the reference is unavailable. |
| `origin`, `scope` | Categorical policy layer and scope. Older repository observations can use `origin: "repository"` or `"user"` and `scope: "repository"`. Failover uses `origin: "user"`, `scope: "host"`. |
| `warning`, `file` | An older repository configuration diagnostic code and `.awb.yml`, `config.yml`, or `null`. |
| `event`, `count`, `limit`, `mode`, `approved`, `scope` | Older logs may include these fields for Manager turn counts. The native hook identifies the advisory by `rule: "manager-work-limit"`. |

#### Native mapping and provenance

| Harness or envelope | `harness_session_id` | `turn_id` | `call_id` | `parent_call_id` |
| --- | --- | --- | --- | --- |
| Claude Code | `session_id` | `null` | `tool_use_id` on tool events | `null` |
| Codex CLI | `session_id` | `turn_id` | `tool_use_id` on tool events | `parent_tool_use_id` on tool events |
| Antigravity | `conversationId` from the original hook envelope | `null` | `toolCall.id` | `null` |
| Copilot CLI | `sessionId` in GitHub format, `session_id` in Claude-compatible format | `null` | `null` | `null` |

Every source record has `source_kind` and `source_revision` (each a string or `null`) and a string `linkage_status` from `native`, `verified`, `ambient_hint`, `ambiguous`, or `unavailable`. Missing links use null source fields and `unavailable`. Conflicting native T3 mappings use a null thread ID and `ambiguous`.

| Link | Source kind, revision, and status when available |
| --- | --- |
| `invocation_id`, `harness` | `hook_runtime` and `hook_registration`, respectively, at `awb-hook/v1`, `verified`. |
| `harness_session_id`, `turn_id`, `call_id`, `parent_call_id` | `hook_stdin`, `awb-hook/v1` (AWB's mapping revision), `native`. A missing field stays null. |
| `t3_thread_id` | `t3_provider_projection`, `v2`, `verified` for a unique native-session mapping. The Codex adapter reuses its provider lookup. The Claude adapter reuses provider lookups already performed by policy and skips native-agent envelopes that can share a parent session. Otherwise a valid `T3CODE_THREAD_ID` is `t3_environment_variable`, null revision, `ambient_hint`. An ambiguous or unresolved native mapping suppresses the ambient thread. |
| `t3_environment_id` | `t3_environment_file`, null revision. `verified` when paired with a uniquely mapped native thread and `ambient_hint` when paired with an ambient thread. |
| `lane`, `lane_id` | `workspace_label`, `awb-hook/v1`, `ambient_hint` for the workspace. `roster_snapshot`, decimal roster generation as a string, `verified` for the exact roster owner. |
| `tool_namespace` | `hook_tool_adapter`, `awb-hook/v1`, `native`. This classifies the hook's tool name or recognized T3 wrapper. |
| `policy_revision` | `compiled_workers`, the same SHA-256 as `policy_revision`, `verified`. |
| `origin_id`, `t3_run_id` | Null source fields and `unavailable` in producer rows. |

The Antigravity adapter may use a T3 thread or a prompt-derived key internally for policy state. Only the original Antigravity conversation ID can populate the native session field. AWB emits neither a prompt-derived turn ID nor a T3 run inferred from a running thread. Claude prompt IDs and T3 parent thread IDs have different meanings from native turn IDs and parent call IDs. Recipient addresses from tool arguments never supply caller lineage.

#### Local audit and joins

On retry or resume, each execution gets a new `invocation_id`. The native IDs follow the harness envelope and can repeat across retries and across pre- and post-tool events. Preserve nulls. Deduplicate native calls with a verified `(origin_id, harness, harness_session_id, call_id)` key, keeping a separate record of each hook invocation. T3 thread and run keys need their environment namespace. Use only verified native or ingest links for joins. Count metered cost once at the inference record and link calls, invocations, and rules to it. AWB emits no costs or timestamp-based joins.

The streams carry metadata only. The hook accepts bounded identifiers from explicit fields, rejects raw paths, whitespace, and common credential shapes in IDs, and writes no prompts, command text, tool arguments, message bodies, reasons, or credentials. The audit writer itself adds no subprocess or network work. An interrupted hook or failed audit write can leave missing rows. Retained CI compares a synthetic fixture with real hook output.

`awb status` reads up to 9 MiB per daily file in `denials` and counts `rule` rows with `outcome: "block"` and legacy hard denials. It skips advisories, repository diagnostics, approval and exception uses, and any older invocation rows in those files. Readers should tolerate older rows without a schema or lineage fields.

Use `awb rules list` to see the built-in checks for the installed version. A rule ID can cover several operations. The following command shows why a Worker can watch a pull request but cannot create a recurring job.

```sh
awb rules show worker-automation --json
```

Look at each entry in `checks`. The pull request watch is advisory. Creating persistent automation is blocked. The inventory describes the expected behavior for each scope. To investigate a particular call, match its rule records by `invocation_id` and check the harness result to see whether the operation actually ran.

A configured direct inbox failover records `decision: "exception-used"` after the queue check and a successful footer rewrite, before emitting the rewritten tool input. If that write fails, the hook blocks the send under `chief-routing-failover`. Other writes are best-effort.

#### Approval uses

Filter `awb-hook/v1` rule rows on `decision: "approval-used"`. The row shares `time`, `lane`, `lane_id`, `invocation_id`, and normal lineage with the invocation. Its `time` is the tool hook's UTC timestamp. Manager work approvals use `manager-edit` or `manager-shell-write` in the `default` group when the approval suppresses the corresponding advisory, and `browser-grant` in the `hard` group when a private browser action uses the approved turn's grant. A wrapped browser action with an unrecognized route records the outer tool name and omits the nested route and its arguments from logs.

`l3-approval` in the `hard` group records an approval accepted by the tier or reserved-model gate. The hook uses the brief for the individual dispatch, launch, or batch entry, including recognized direct and wrapped T3 calls and shell-parsed `codex exec` briefs. A call blocked by a later check produces no approval-use rows. When Codex supplies conflicting `cmd` and `command` fields, an L3 use is recorded only when both fields use the same normalized reference for the rule. A Manager shell-write use requires both fields to qualify for the shell-write advisory. Copilot's Git-only hook has no approval-use gates.

A single accepted approval line can cite `decision:123`, `decision 123`, `decision #123`, a T3 message receipt in the form `<thread-suffix>:<message-number>`, or a T3 v2 thread link with two UUIDs. The thread suffix has eight hex digits. The decimal part of a decision or receipt has 1–16 digits and starts with a nonzero digit. A citation may stand alone or appear in an angle-bracket or Markdown link. The hook emits lowercase `decision:123`, `<thread-suffix>:<message-number>`, or `t3-thread:<environment UUID>:<thread UUID>` respectively, and also accepts those normalized forms. A thread-level reference identifies the cited thread. The hook has no message binding or citation verification. Unsupported, ambiguous, or missing citations, including URLs with queries or fragments and legacy turn state without a reference, yield `decision_ref: null`.

Manager turn state in `manager-turns/*.json` records `approved: true` for an accepted `Manager work approval:` line. It stores `approved_at` as an ISO 8601 UTC timestamp when the hook records that line and `approval_ref` as the normalized citation or `null`. Claude and Codex record receipt on prompt submission. Antigravity records receipt when a tool hook first sees the prompt for its run and prompt identity. These fields stay fixed on work-count updates and Codex steers within the same native turn. A new turn resets them and includes them only when its prompt contains an approval line. Raw approval text is discarded. Turn-cap advisories can report `approved`. Approval-use rows use `decision_ref` and the tool hook's `time`.

Each allowed hook execution emits at most one row per `(invocation_id, rule, decision_ref)`, including one per rule when the reference is unavailable. Repeated uses of the same reference in a shell command or batch therefore count once for that rule in that invocation. Keep retries as separate invocations and use the verified native call key above when measuring distinct native calls. These rows measure AWB's pre-tool policy decision. Tool execution and success require separate evidence.

## Harness and platform coverage {#coverage}

- **Claude Code** registers a broad PreToolUse hook, turn setup, a footer reminder at Stop, and selected post-tool checks.
- **Codex CLI** needs [trusted hooks](./troubleshooting.md#codex-trust). Its PreToolUse matchers cover shell commands, patches, spawning agents, and the registered T3 tools, including wrapped calls. The adapter denies a protected action if it cannot establish the required approval.
- **Antigravity CLI** needs the opt-in workspace hook. The adapter applies covered shell, native tool and T3 checks, and returns safe argument changes through `overwrite`.
- **Copilot CLI** offers opt-in protection for recognized shell Git operations. Malformed hook envelopes remain protocol errors.
- **Windows** uses PowerShell for supported shell events. A read-only Worker can use a limited group of recognized reads. The share CLI requires POSIX file permissions.

For repository policy experiments and decision provenance, use [the rule dry run](./repository-config.md#dry-run).
