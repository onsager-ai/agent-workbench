# Worker configuration and native controls

## Effective configuration

The distributed `workers.yml` supplies schema version 2 defaults. It is overlaid by optional `~/.agents/skills/example-workbench/workers.yml`, then by the machine-specific override at `$XDG_CONFIG_HOME/agent-workbench/workers.yml` when XDG is nonempty and absolute, otherwise `~/.config/agent-workbench/workers.yml`. Mappings merge by key, lists replace wholesale, and null deletes a tier. The selected profile overlays the merged base; profiles may be defined in any layer. The first `select` rule whose expanded real path contains the working directory wins. Otherwise `profile` selects the default, or null uses the base. Run `agent-workbench workers --cwd PATH` to read effective JSON and the chosen profile. Do not merge files by hand or create/rewrite user configuration merely to dispatch. Skill updates leave user configuration alone.

Tier names are configurable. Each tier identifies its client with `harness` (`codex` or `claude`) and `model`, with optional `effort`, `timeout_s`, `budget_usd`, route, quota brake and opt-in settings. Harness identifies the client, not the model vendor. A positive finite `budget_usd` is a Claude-only target; null adds no monetary cap. Never invent a cost amount. Native billing and quota limits still apply. The interactive Manager keeps its selected model and permissions.

A tier with `provider` uses that nonblank T3 provider instance ID and dispatches only through `delegate_task`. `harness` is optional for that tier; if present, it does not select the route. No native agent or CLI route is generated, and provider tiers are not valid for top-level thread launch or model configuration. For T3 delegation, use the exact tier `model`. Pass the tier’s `options`, a map of string or boolean values, as `target.options`; the hook does not check those values against the tier.

`access` defaults to `write`. `isolation` lists the modes allowed for `delegate_task`: `shared`, `worktree`, or both. A write tier defaults to both. A `read-only` tier defaults to `shared` and cannot list `worktree`. An omitted dispatch isolation counts as `shared`. `stamp`, if set, must be nonblank and adds text after `Role: Worker`; if unset, read-only tiers get a line forbidding file edits, commits, pushes, PRs, and state changes. The stamp is an instruction, not a permissions setting.

Optional `routing` maps free-form job kinds to ordered lists of configured tier names. Managers follow the effective `routing` shown by `agent-workbench workers`; the hook does not enforce the order. Ladder approval and opt-in rules still apply.

## Profiles and installation

`claude_route` is a Codex tier's model ID for dispatch from Claude Code. Null leaves it as a [Codex Worker](codex-workers.md). Claude tiers use their `model` directly. The optional `codex` profile leaves Luna, Terra and Sol routes null. Users may supply gateway IDs; gateway routing relies on workbench-setup's absolute compaction window and `policy.context.gateway_window`. Without them, Claude Code assumes 200k for those IDs, and routed Codex subagents can compact early, thrash autocompact, and stop using tools.

For gateway or CC Switch setups, copy this `neutral` profile into `~/.agents/skills/example-workbench/workers.yml` or `~/.config/agent-workbench/workers.yml`. If the file already has a `profiles` mapping, add `neutral` under it.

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

To use `neutral` only for a directory, replace `profile: neutral` with `select: [{path: ~/work, profile: neutral}]`, or add that entry to your existing `select` list. Define `fast-backup` or `standard-backup` under `profiles.neutral.tiers` and put it after the primary tier if your provider offers a fallback. Ladder overrides replace the whole list.

The aliases follow `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, and `ANTHROPIC_DEFAULT_OPUS_MODEL` in Claude Code. Use a full model ID to pin the route Claude Code requests.

When migrating tier names, change the tier keys, ladder entries, and dispatch references together. Run `agent-workbench install` after editing the override and start a new session. Setup generates the union of routable tiers across the base and all profiles in `~/.claude/agents`. A name must keep the same model, route and effort across profiles; rename tiers that differ. Removing a route removes its generated file when no other profile needs it.

Unknown keys and invalid configuration fail installation without changing managed files. Setup preserves private instructions outside its managed block.

## Native controls

`policy.max_auto_rework` is nonnegative. A tier's optional `weekly_brake_percent` must be greater than 0 and at most 100. Read target values from effective configuration and apply supported native controls. A configured target does not prove a subagent supports it. Report unsupported or unverified model, effort, timeout, budget, and context settings honestly. Native timeout/budget enforcement is used only where exposed; Manager tracking is not a hard runtime limit.

Manager turn counts warn after five counted calls for Claude and enrolled Codex Managers or eight for Antigravity Managers. The hook logs each overage. Older configurations can still contain `policy.manager_turn_cap_mode` or `policy.stop_classifier`. The hook always treats work counts as advisory and no longer classifies final assistant prose.

`policy.thread_limits` controls the T3 thread observation arguments checked by the shared `PreToolUse` hook:

```yaml
policy:
  thread_limits: {list_limit: 25, read_limit: 20, run_limit: 3}
```

Repo and personal `workers.yml` settings and profiles may set positive integers to lower each cap; merges keep the smallest valid value, bounded by those shipped maxima. A list call also needs `settled: false` or a nonempty `statuses` list. With `allProjects: true`, it needs a nonblank `titleContains` or nonempty `statuses`; with `includeSubagents: true`, it needs a nonblank `projectId`. A read call needs `limit`; `runLimit` may be omitted, and an explicit numeric value cannot exceed its cap. These checks apply to Managers and Workers when a matching hook event arrives. Claude Code registers all PreToolUse tools. Codex registration includes the direct and regular T3 list/read aliases after hook install and trust; without a trusted hook, shared instructions are guidance only. Antigravity requires the workspace hook opt-in and a matching tool name; instruction-only installs and unmatched tools do not produce an enforcement event. CI fixtures cover hook decisions and generated registrations, but do not establish that a live harness session received or enforced an event. Current T3 tool descriptions expose read maxima of 100 for `limit` and 50 for `runLimit`, but no defaults. The list description exposes neither a default nor a maximum. This policy keeps the task caps above; no live runtime call was made to infer defaults or event visibility.

`timeout_s` is a planning target for the brief. Track actual elapsed time and concurrency alongside the runtime's own capacity limits. Generated Claude Code subagents carry model, effort and `disallowedTools: AskUserQuestion`; track elapsed time and stop overruns using native controls.

`policy.manager_models` lists exact T3 model IDs that a Manager can use when launching or creating a thread with a quoted `L3 approval: <link to the approval>` in its launch text or prompt. Set it to a list of nonblank strings such as `[example/manager-model]`. The default `[]` grants no exception. Profiles inherit the base list and can replace it. Managers can use this list to configure targets listed in `policy.manager_threads`. For a configure-only exception, use `policy.manager_model_pairs`, a list of mappings with exact `thread` and `model` IDs. Each pair grants only the corresponding target and model combination.

`policy.schedules` lists registered recurring T3 schedules by `name`, `thread`, and exact `schedule`. A Claude Manager in the registered thread can create a matching thread-bound schedule. Set the optional `task_id` to the existing T3 scheduled task ID to also allow that Manager to re-enable it with `scheduledTaskId` and `enabled: true`. Re-enable calls can also supply `environmentId`. When a create or re-enable call supplies `freshSession`, it must match the entry’s optional `fresh_session` boolean, which defaults to `false`.

The bound Manager can update a registered `interval` task's prompt in its own environment by passing only the registered `scheduledTaskId` and a nonblank `prompt`.

A bound Manager in a current turn can update an existing registered task's schedule in place by passing only `scheduledTaskId` and `schedule`, matching the registered `task_id` and `schedule` in `policy.schedules` from the bound thread in the local T3 environment. Codex Managers can update only `fixed_time` and `once` schedules this way.

### Context windows

Installation uses the base `policy.context` because native harness settings are shared across directories. `max_tokens` sets Claude Code's `autoCompactWindow` and the default for Codex's `model_auto_compact_token_limit`. Set `codex_compact_tokens` to a positive integer to override the Codex compaction limit, or leave it null to use `max_tokens`. `gateway_window` still sets the assumed window for unknown Claude gateway IDs without `[1m]`. `codex_window` optionally sets Codex's `model_context_window`.

`manager_window` is null by default, so Managers use `max_tokens`. Set it to a positive integer to give Managers their own window. In Claude Code v2.1.288 or later, setup writes `modelSettings.<model>.autoCompactWindow` for each ID or alias in `manager_models`, which defaults to `[claude-opus-5-5]`. Use the canonical ID for a built-in model and the exact ID for a gateway alias. Claude Code supports configured windows of at least 100,000 tokens. Install and status warn when a Worker uses a configured Manager model because that Worker shares the smaller native window. A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` set outside Workbench takes precedence over these settings.

`worker_window` is null by default; when set, it must be at least `100000` and adds `autoCompactWindow` to every generated Claude subagent. Claude Code applies this frontmatter only to subagents and caps it at the window granted by that model's settings, so it can lower the Worker window but cannot raise it. It does not affect `codex exec` Workers.

To apply a set Manager window in Codex, add `-c model_auto_compact_token_limit=<manager_window>` to the Manager's harness launch arguments, for example in T3 Code's Codex provider launch arguments. `codex exec` Workers use the shared limit from `~/.codex/config.toml`.

At the cap, the harness compacts in place in the same thread. The Manager takes no action. Restart existing sessions to apply configuration. Compaction does not enforce a hard request-token limit.

PreToolUse hooks use the active Workbench profile for Worker defaults. Provide an explicit model and effort when useful, or use the harness's effective defaults. Reserved L3 and approval-required tiers still need the approval line. Read-only isolation, verified scope, and effective native sandbox settings govern protected dispatches.

A workbench-setup PostToolUse check compares the resolved Agent/Task route with the configured tier at async launch. For completed runs it also checks transcript models. It compares an alias against its `ANTHROPIC_DEFAULT_*_MODEL` target when the hook environment supplies one. With an unknown alias target, it reports the observed model without a mismatch warning.

## Chief PM inbox exception window

`policy.inbox_intake.chief_exceptions_until` accepts a UTC deadline in `YYYY-MM-DDTHH:MM:SSZ` form. Omit it or use `false` to keep ordinary inbox handling. Until the deadline, a covered text send to the configured Chief PM must be an owner-action exception from the configured Coordinator or a queued result or review from a T3 Worker whose verified parent is the Chief PM. The hook stamps and queues admitted text. It blocks attachment sends to the Chief PM using the local T3 environment. Queue reads remain available, and edits, cancellations, reorders, and promotions to steer require a verified top-level Chief PM session in its configured environment.

These decisions apply to matching calls observed by installed, trusted AWB hooks. Unmanaged T3 clients and T3's internal delivery run under native T3 controls. In Antigravity, the hook can authenticate an exception or Chief PM queue mutation only when the event's conversation ID resolves to a unique native T3 session mapping that agrees with the ambient thread. The hook denies admission or mutation when the caller has only Manager enrolment and ambient thread metadata. The synthetic CI fixtures exercise the mapping check. Live Antigravity mapping availability remains unverified.

For a synthetic rehearsal, invoke the hook directly with `--workers` pointing to a separate compiled policy copy and set `AGENT_WORKBENCH_STATE_HOME` for that invocation to a temporary directory. Use a fixture `T3CODE_HOME`, a synthetic recipient, and a synthetic hook event on stdin. Compare the hook's decision with the deadline active and disabled. This invokes the policy hook against the fixture. The installed policy, emergency routes, and T3 service stay outside the rehearsal.

## WB_MSG shadow attribution

On supported POSIX hosts, the existing T3 send hook can add an Ed25519 signature to the stamped `WB_MSG` footer for observation. Signatures carry zero authority. Admission, routing, queue policy, and receipts operate independently of signing. Any unavailable config, key, or sender binding leaves the ordinary stamp intact.

Signing is off by default. Opt in with numeric `version: 1` and `enabled: true` in `wb-msg-signing.json` in AWB's state directory. The hook reads it on each candidate send. Use a nonempty regular file no larger than 64 KiB, owned by the hook user and mode `0600`. A missing or unsupported version leaves signing off.

```json
{
  "version": 1,
  "enabled": true,
  "bindings": [
    {
      "harness": "claude",
      "environment": "example-environment",
      "thread": "example-thread",
      "key_file": "/absolute/path/to/manager-ed25519.pem"
    }
  ]
}
```

Each entry binds one local Manager by exact `harness`, T3 `environment`, and T3 `thread`. Put the absolute path of the private Ed25519 PEM in `key_file`. Use a nonempty regular file no larger than 16 KiB, owned by the hook user and mode `0600`. The hook rejects a symlink at either filename. Keep private keys outside repositories and backups, and keep key material out of settings, environment variables, receipts, and logs. Rotate keys every 90 days. Set `enabled` to `false` or remove the settings file to resume stamp-only sends.

File permissions restrict access by other Unix users. Any process running under the hook's Unix UID can read the keys or modify the settings and sign as another Manager sharing that UID.

### Hook coverage

- **Claude Code** (`claude`) requires the native PreToolUse event with a unique local mapping from the Claude session to the top-level T3 thread in the hook context.
- **Codex** (`codex`) requires an installed, trusted hook, Manager enrolment, and native T3 thread context. The hook requires a unique local mapping from the Codex session to that same top-level T3 thread.
- **Antigravity** (`antigravity`) requires the workspace hook opt-in and a matching tool event. Coverage relies on Manager enrolment for the top-level T3 thread in the hook context. The applicable event does not establish a native session mapping.

Coverage includes direct `t3_thread_send` calls and recognized T3 `tool_call` envelopes that dispatch this text send. It also includes Antigravity's recognized `call_mcp_tool` envelopes for those paths. The installed hook must see a matching name and argument shape. Unmatched aliases, envelopes, and deferred calls without usable native context fall outside signing coverage.

The signer excludes non-POSIX hosts and known Workers. Uncovered surfaces include attachment sends, native messages without a matching send event, message edits, shell or non-T3 sends, text that would exceed the T3 prompt limit once signed, and text without one final stamped footer after a nonempty body.

### Signature v1

The hook appends `sig_v=1 kid=ed25519-<sha256> sig=<signature>` to the final stamped footer. The key ID uses the full lowercase SHA-256 digest of the public key's DER SPKI encoding. `sig` is the unpadded base64url Ed25519 signature. Verify the UTF-8 encoding of these four parts joined with one LF each, with no additional final LF:

1. `awb-wb-msg/v1`
2. Destination T3 environment ID. A send with no explicit destination environment uses the local environment.
3. Destination T3 thread ID.
4. The exact delivered message with only the final ` sig=<signature>` token removed. This includes the full body, all stamped footer fields including `re`, `sig_v`, and `kid`. T3 trims outer prompt whitespace at delivery. Preserve all interior bytes, including CRLF and Unicode, during verification.

Observe coverage for 48 hours per enabled harness using existing T3 delivery and telemetry records. For each harness, count deliveries for the enabled bindings as signed when the final text carries all three signature fields, unsigned when the final text is visible without those fields, or unobservable when a recorded delivery lacks enough evidence to classify it. Report any uncovered surface whose delivery count is itself unavailable. Signature presence measures coverage. Cryptographic verification, a cross-product key registry, revocation, and replay counting are separate work.
