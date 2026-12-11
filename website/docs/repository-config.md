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

The typed dry run reports [rule decisions and effects](#rule-contract). It grants no permissions. The installed [policy hooks](./policy-hooks.md) still apply, and the repository retry limit uses its own resolver. For everyday Worker selection and rework limits, use [workers.yml](./workers-config.md).

## Rule contract and rollout {#rule-contract}

All conditions in a rule's `when` must match. A scalar checks equality, and a nonempty list checks whether the fact is one of its values. Each action accepts a defined set of facts and types. Validation rejects unknown fields or values, duplicate IDs, and empty condition maps or lists.

The strictest matching decision wins. The default is `allow`, subject to the installed guards. The dry run reports the decision and its effect separately. It reports the effect as `unenforced` if missing facts could make the decision stricter or if a matching `ask` depends on reaching a human. Use `--show-origin` to see the file location and decisions overridden by each winning rule.

### Try the dispatch demonstration {#dispatch-demo}

In a test worktree, add `{id: demo-worker-dispatch, decide: deny}` under `rules` in `.awb.yml` and run the demo.

```sh
awb rules test --action worker.dispatch --fixture demo --repo .
```

The demo uses a built-in rule layer. For an otherwise allowed T3 delegation, a matching demo denial can write a `would-deny` record to the local AWB denial log while the existing hook decision still applies. `awb status` excludes these observations from enforcement denial counts.
