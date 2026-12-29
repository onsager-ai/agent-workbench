---
title: Worker configuration
description: Choose Worker models, set tier limits, and select a profile for each workspace.
---

Use the Worker settings in `~/.awb/config.yml` to choose the models AWB uses for delegated work and set the limits each Worker should run under.

## Default tiers and when each is used {#default-tiers}

The five built-in Claude tiers are `haiku`, `haiku-review`, `sonnet`, `sonnet-review`, and `opus`. The default `codex` profile adds `luna`, `sol`, and `terra`.

| Tier | Model | Harness | Access | Typical use |
| --- | --- | --- | --- | --- |
| `luna` | `gpt-6-luna` | Codex | Write | L1 bounded implementation |
| `haiku` | `claude-haiku-5-5` | Claude Code | Write | L1 bounded implementation in Claude Code |
| `haiku-review` | `claude-haiku-5-5` | Claude Code | Read-only | L1 review of a small, focused change |
| `sol` | `gpt-6.2-sol` | Codex | Write | L2 technical exploration, research, or architecture |
| `sonnet` | `claude-sonnet-5-5` | Claude Code | Write | L2 technical exploration, research, or architecture in Claude Code |
| `sonnet-review` | `claude-sonnet-5-5` | Claude Code | Read-only | L2 review of a complex change or design |
| `opus` | `claude-opus-5-5` | Claude Code | Write | L3 work that needs the strongest model, with approval |
| `terra` | `gpt-6.1-terra` | Codex | Write | Explicitly assigned bounded work |

The `-review` tiers are read-only reviewers. Terra is opt-in and sits outside the ladder. The default `codex` ladder tries tiers in this order when no route is configured for the job kind.

```yaml
ladder:
  - {level: L1, tiers: [luna, haiku, haiku-review]}
  - {level: L2, tiers: [sol, sonnet, sonnet-review], start_for: [spike, research, architecture]}
  - {level: L3, tiers: [opus], approval: required}
```

- Start at **L1** for a bounded, well-specified change.
- Start at **L2** for a spike (a time-boxed technical investigation), research, or architecture work. The `start_for` list names the task kinds that can start at this level.
- If a failed attempt or rework shows you need a more capable model, move up one level. Count automatic reworks across tiers after the initial attempt. At `policy.max_auto_rework` (default `2`), return the task to the Manager.
- Get task-specific user approval before dispatching at **L3**. See [Worker approval](./policy-hooks.md#tool-checks) for how to cite it in the brief.

Run `awb workers` from your workspace to see the effective profile, tiers, and ladder. Use `awb workers --cwd PATH` to inspect a different workspace.

## Where to put overrides {#files}

Put user settings in `~/.awb/config.yml`. Set `AWB_HOME` to an absolute directory to use its `config.yml` and default `decide.key`. AWB rejects a relative `AWB_HOME`. An explicit `awb --home PATH` uses `PATH/.awb` in place of `AWB_HOME`. The setup state and generated `workers.json` still live under `~/.local/state/agent-workbench` for the selected home.

AWB resolves Worker settings in this order.

1. The installed `orchestrate-harnesses` skill supplies the distributed defaults.
2. Set `personal_skill: example-team` in the user file to select `~/.agents/skills/example-team`. AWB loads that skill's `config.yml` and the `*.yml` fragments in `config.d/` in filename order. The team maintainer manages these files.
3. Worker settings in the user file overlay the team and distributed settings.
4. The selected profile overlays the merged base. The first entry in `select` whose `path` contains the working directory wins after path resolution. AWB expands `~` in the path. Otherwise AWB uses `profile` (shipped default `codex`). Set `profile: null` to use the base when no entry matches.

The user file accepts the Worker keys `defaults`, `tiers`, `ladder`, `routing`, `profiles`, `profile`, `select`, and `policy`. The user file also accepts `personal_skill` and the [`decide` settings](./decide-config.md). Mappings merge by key, lists replace whole lists, and setting a tier to `null` removes it. `policy.thread_limits` keeps the smaller cap when layers overlap. Team fragments append only `policy.schedules`, `policy.manager_threads`, and `policy.manager_model_pairs`, with duplicate identities rejected. Typed rules are composed by ID. [Repository restrictions](./repository-config.md) stay out of the generated Worker bundle.

See the [upgrade guide](./upgrade-rollback.md#config-migration) for legacy user files and team layouts.

## Set up a custom workspace profile {#example}

Add this partial override to your user `config.yml`. Replace the example model with an exact ID available in your Codex client and the path with your workspace. This profile leaves the default routes in place elsewhere.

```yaml
version: 3
profiles:
  example-work:
    tiers:
      example-fast:
        harness: codex
        model: example-fast-model
        effort: medium
        timeout_s: 1800
    ladder:
      # Tiers in this ladder that the profile does not define come from the built-in base.
      - {level: L1, tiers: [example-fast, haiku-review]}
      - {level: L2, tiers: [sonnet, sonnet-review], start_for: [spike, research, architecture]}
      - {level: L3, tiers: [opus], approval: required}
select:
  - {path: ~/example-work, profile: example-work}
```

```sh
awb workers --cwd ~/example-work
awb install
```

Check the selected profile and resolved tiers in the first command's JSON output. Install applies managed agent and hook changes. Start a new harness session afterward. If validation fails, fix the reported key or tier before applying. For provider presets, see [Worker provider setup](./worker-provider-setup.md).

## Defaults, tiers, and routing {#tiers}

In the user file, `version` is `3` when supplied. Each entry of `profiles` can set `defaults`, `tiers`, `ladder`, `policy`, and `routing`, subject to base-only policy fields.

| Key in a tier | Value and behavior |
| --- | --- |
| `model`, `harness` | Use the exact native model ID and a client name of `claude` or `codex`. `harness` is optional for a tier with `provider`. |
| `effort` | Native reasoning effort string. The shipped default is `medium`. Choose a value supported by your client and model. |
| `timeout_s` | Positive integer ceiling in seconds. The shipped default is `7200`. Size each dispatch to the task within this ceiling. |
| `budget_usd` | Positive finite Claude budget target in USD. The shipped default `null` adds no AWB monetary cap. |
| `weekly_brake_percent` | Optional quota threshold above 0 and at most 100. |
| `claude_route` | Codex-tier model ID to use from Claude Code. The shipped Codex tiers set it to `null`, which leaves the `codex exec` route. |
| `opt_in` | Defaults to `false`. An opt-in tier stays outside the ladder and requires an explicit choice. |
| `provider`, `options` | For T3-only delegation, pass the exact provider instance as `target.providerInstanceId`, the model as `target.model`, and the map of string or boolean options as `target.options`. The hook checks provider and model. |
| `access`, `isolation` | `write` (default) allows `shared` and `worktree` by default. `read-only` allows only `shared`. Omitted dispatch isolation means `shared`. |
| `stamp` | Optional nonblank text appended to a T3 Worker brief. Read-only tiers get a default instruction when omitted. |

`defaults` supplies `effort`, `timeout_s`, and `budget_usd` to every tier unless overridden. The harness determines which controls it can enforce. Use native permissions for isolation and check your provider's usage for actual charges.

`ladder` is an ordered list of entries with a unique `level` and an ordered `tiers` list. Each tier can occur once. Optional `start_for` lists task kinds that may start at that level, and `approval: required` gates dispatch.

`routing` maps job kinds to ordered lists of configured tiers for Manager fallback. It guides tier selection. Ladder and approval checks still apply. Keep the model, route, effort, and access consistent for a tier name across profiles, or use distinct names.

## Policy and context targets {#policy}

| Key | Default and effect |
| --- | --- |
| `policy.max_auto_rework` | `2`. Nonnegative integer limit on automatic rework attempts before the Manager takes over. |
| `policy.thread_limits` | `{list_limit: 25, read_limit: 20, run_limit: 3}`. Positive integer ceilings for T3 thread observation. Overrides may lower each cap. |
| `policy.stop_classifier` | AWB still validates this setting in older configurations. The native Stop hook ignores it and never sends replies to the configured classifier. |
| `policy.context.max_tokens` | `300000`. Default compaction target for Claude Code and Codex. |
| `policy.context.gateway_window` | `null`. Optional assumed context size for Claude Code gateway models. Set it to the advertised window. |
| `policy.context.codex_window` | `null`. Optional Codex `model_context_window` setting. |
| `policy.context.codex_compact_tokens` | `null`. Set a positive integer for Codex's `model_auto_compact_token_limit`. When unset, Codex uses `max_tokens`. |
| `policy.context.manager_window` | `null` uses the shared target. Set a window for Claude models in `policy.context.manager_models` (default `[claude-opus-5-5]`). For a separate Codex Manager target, pass `-c model_auto_compact_token_limit=<tokens>` at launch. |
| `policy.context.worker_window` | `null`. If set, use at least `100000`. Adds a compaction window to generated Claude subagents, capped by the model's native window. |

Context settings use the merged base policy because native settings apply across directories. Compaction shortens conversation history in the same session. Native context and request limits still apply.

If a manual edit to a managed native context setting exactly matches the new policy target, a successful `awb install` updates the ownership record and prints one note naming the setting. Other manual edits to managed context settings cause a conflict. Uninstall removes only values that still match the ownership record.

## Advanced policy {#team-policy}

These settings are for teams using T3 with AWB's policy hooks. See [hook coverage](./policy-hooks.md#coverage) for installation and trust requirements.

[Check your installed version](#typed-rule-rollout) before adding `policy.rule_mode` or `policy.agent_policy`.

| Setting | What it controls |
| --- | --- |
| `policy.manager_models` | Exact T3 model IDs eligible for Manager thread creation with a task-specific approval citation. Defaults to an empty list. |
| `policy.manager_threads`, `policy.manager_model_pairs` | Targets a Manager can configure. A model pair grants a configure-only exception for one exact `thread` and `model` combination. |
| `policy.schedules` | Optional T3 schedule preferences by `name`, `thread`, and `schedule`. An optional `task_id` matches updates to an existing task. The hook records deviations from the preferred schedule or `fresh_session` value as guidance. |
| `policy.browser.profiles` | Maps dedicated browser profile IDs to their permitted HTTPS URL prefixes in `urls`. No dedicated profiles are enabled by default. |
| `policy.one_shot_jobs`, `policy.one_shot_thermal_hosts` | Register exact foreground jobs for eligible Workers and identify hosts that must pass a thermal check before running them. |
| `policy.rule_mode` | `preview` or `enforce` in the trusted user or team base `config.yml`. When omitted, the hook behaves as in `preview`. |
| `policy.agent_policy` | Absolute path to an operator-supplied `agents.yml`, set in the trusted user or team base `config.yml`. AWB reads a user-owned regular file without symlinks and rejects group or other write access on Unix. Ordinary shell hooks use only `rules.github-polling` from this file. It defaults to `warn`. Set it to `off` to suppress the advisory on recognized waits. This setting grants no tool, role, or workspace access. |

## Enable or roll back typed rules {#typed-rule-rollout}

AWB 0.6.0 lacks `policy.rule_mode`, `policy.agent_policy`, and live typed rules. Check your installed version with `awb --version` and look for `configured-rule` with `awb rules show configured-rule`. If that rule is missing, leave both keys out and use the installed version's `awb rules test --help` for the dry-run options it supports.

Install or update with the release's [managed setup procedure](./upgrade-rollback.md#upgrade). Setup retains valid user `policy.rules` in the compiled `workers.json`. An existing rules list leaves live enforcement in preview unless a trusted user or team base config explicitly selects `enforce`.

1. Review the [rule sources and precedence](./repository-config.md#dry-run). Use `awb rules test --show-origin` with the action, worktree, and representative facts. Review the winning decision and predicted effect.
2. To enable enforcement, set `policy.rule_mode: enforce` in the trusted user or team base config and run `awb install` to recompile. Confirm the generated bundle has `base.policy.rule_mode` set to `enforce`, then check [setup and hook trust](./troubleshooting.md#status). The hook uses the compiled mode.
3. To roll back the mode, set `policy.rule_mode: preview` in the effective base config and run `awb install` again. The user file takes precedence over the team base. Confirm the compiled mode and hook trust after recompiling. Use the [upgrade rollback procedure](./upgrade-rollback.md#operator-upgrade) to reverse a release upgrade.

Recompile after changing the operator's `agents.yml` advisory settings. A workspace guard has its own [review and regeneration steps](./policy-hooks.md#declarative-guard).
