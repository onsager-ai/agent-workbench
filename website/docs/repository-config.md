---
title: Repository configuration
description: Declare tighter repository policy and inspect its effect with a dry run.
---

The v3 repository subset lives at `.awb/config.yml` in the Git worktree root. A repository can only tighten the policy from the resolved profile. The rule dry run and the dispatch observation hook both read this file.

## File location and schema {#schema}

The v3 loader reads up to 64 KiB from a regular file in the canonical Git worktree, including a linked worktree. It rejects symlinks at `.awb` and `config.yml`, duplicate keys and rule IDs, YAML aliases, null values, and keys outside the subset below. A missing file leaves the upstream policy in effect.

| Key | Allowed value |
| --- | --- |
| `version` | Required integer `3`. |
| `policy.rules` | For an inherited ID, supply only `{id, decide}`. Decisions can stay the same or tighten in the order `allow`, `ask`, `deny`. For a new ID, supply a complete rule with `id`, `action`, `when`, `decide: deny`, and `reason`. |
| `policy.max_auto_rework` | Nonnegative integer at or below the resolved limit. Zero disables automatic rework. |
| `policy.thread_limits` | Positive integers for `list_limit`, `read_limit`, or `run_limit` at or below their effective upstream caps, including the built-in ceilings. Omitted fields inherit. |

For example, this v3 file disables automatic rework in the repository when read by the v3 loader.

```yaml
version: 3
policy:
  max_auto_rework: 0
```

## Migration and runtime coverage {#runtime}

For one release, AWB accepts a version 1 `.awb.yml` at the worktree root when `.awb/config.yml` is absent. The legacy format cannot carry `thread_limits`. If both files describe the same settings, AWB uses `.awb/config.yml`. Both cases produce a warning. Different settings are a conflict, and AWB rejects the repository layer.

To migrate, set `version: 3`, move top-level `rules` under `policy`, and commit the file as `.awb/config.yml`. Install and update leave tracked repository files to their maintainers.

Repository rules are observe-only. Dry runs report decisions. The dispatch hook records migration warnings, conflicts, and invalid configuration in the local policy log and can log a `would-deny` for the built-in demo rule. The existing policy hooks still govern tool calls. See [policy hooks](./policy-hooks.md).

The hook blocks agent file tools and common shell commands from writing these repository files, the user `config.yml`, and the default `decide.key` beside it. This guard covers supported tool calls and provides no sandbox isolation. Custom `decide.api_key_file` paths fall outside the guard. Keep the key at the default path.

## Try a repository rule {#dry-run}

The typed dry run composes distributed rules, user rules, and then repository overrides. User rules can add IDs or tighten existing decisions while preserving the action and equivalent match conditions. Profiles, team files, and fragments stay outside this composition.

Add this example under `policy.rules` in your [user config.yml](./workers-config.md#files).

```yaml
policy:
  rules:
    - id: example-worker-schedule
      action: schedule.write
      when:
        senderRole: worker
        scheduleOperation: create
      decide: ask
      reason: Ask before a Worker creates a schedule.
```

Save this example as `.awb/config.yml` at the worktree root.

```yaml
version: 3
policy:
  rules:
    - id: example-worker-schedule
      decide: deny
```

```sh
awb rules test --action schedule.write --repo . \
  --facts '{"senderRole":"worker","scheduleOperation":"create"}' --show-origin
```

Expect a `deny` decision. With `--show-origin`, AWB prints the location of the winning rule and the upstream decision it replaced.

## Rule contract and rollout {#rule-contract}

All conditions in a rule's `when` must match. A scalar checks equality, and a nonempty list checks whether the fact is one of its values. Each action accepts a defined set of facts and types. Validation rejects unknown fields or values, duplicate IDs, and empty condition maps or lists.

The strictest matching decision wins. The default is `allow`, subject to the installed guards. The dry run reports the decision and its effect separately. It reports the effect as `unenforced` if missing facts could make the decision stricter or if a matching `ask` depends on reaching a human. Use `--show-origin` to see the file location and decisions overridden by each winning rule.

### Try the dispatch demonstration {#dispatch-demo}

In a test worktree, add `{id: demo-worker-dispatch, decide: deny}` under `policy.rules` in the same file and run the demo.

```sh
awb rules test --action worker.dispatch --fixture demo --repo .
```

The demo uses a built-in rule layer. For an otherwise allowed T3 delegation, a matching demo denial can write a `would-deny` record to the local AWB denial log while the existing hook decision still applies. `awb status` excludes these observations and repository warnings from enforcement denial counts.
