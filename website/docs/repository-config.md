---
title: Repository configuration (.awb.yml)
description: Declare tighter repository policy and inspect its effect with a dry run.
---

Put `.awb.yml` at your Git worktree root to declare stricter policy for that repository and inspect which rule would apply.

## File location and schema {#schema}

Use one regular YAML file at the top level of each Git worktree, including a linked worktree. The loader takes the root explicitly, checks that Git reports it as the worktree root, and reads up to 64 KiB. It rejects symbolic links, duplicate keys and rule IDs, unknown fields, includes, and exceptions.

| Key | Allowed value |
| --- | --- |
| `version` | Required integer `1`. |
| `rules` | Optional list of `{id, decide}` entries. Each ID must exist upstream. Decisions can stay the same or become stricter in the order `allow`, `ask`, `deny`. |
| `policy.max_auto_rework` | Optional nonnegative integer. The repository resolver requires an explicit upstream retry limit and rejects larger values. |

The typed rule dry run composes distributed rules, machine-local `workers.yml` rules, then repository overrides. A local rule has `id`, `action`, `when`, `decide`, and `reason`. Local rules can add IDs or tighten existing IDs while preserving the action and equivalent match conditions. Profiles, personal skill files, and Worker fragments stay outside this rule composition.

## Try a rule from the worktree root {#dry-run}

Add this example rule under `policy.rules` in your [machine-local workers.yml](./workers-config.md#files).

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

Save this `.awb.yml` in the worktree root.

```yaml
version: 1
rules:
  - id: example-worker-schedule
    decide: deny
```

```sh
awb rules test --action schedule.write --repo . \
  --facts '{"senderRole":"worker","scheduleOperation":"create"}' --show-origin
```

Expect a `deny` decision. With `--show-origin`, AWB prints the location of the winning rule and the upstream decision it replaced.

## Runtime coverage {#runtime}

The typed rule command checks decisions. It grants no permissions and does not evaluate the repository retry limit. The installed hooks keep their current guards. In the separate demonstration path, a matching `demo-worker-dispatch` rule can log a `would-deny` observation for an otherwise allowed T3 delegation. For everyday Worker selection and rework limits, use [workers.yml](./workers-config.md). [Rule contract and rollout](https://github.com/onsager-ai/agent-workbench/blob/main/docs/v0.3-policy-contract.md)
