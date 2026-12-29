---
title: Repository configuration
description: Tighten policy for a Git worktree and inspect the result before enabling enforcement.
---

Put repository restrictions in `.awb/config.yml` at the Git worktree root. AWB 0.6.0 can preview typed rules with `awb rules test`. For live checks, first [verify support in your installation and enable enforce mode](./workers-config.md#typed-rule-rollout). In that mode, AWB checks the nearest worktree of the harness session. For a supported tool with an explicit working directory, AWB also checks that directory's worktree. Either can block the call. The session still determines the caller's policy and thread limits.

For example, a shell started in project A can request a working directory in project B. AWB applies each project's restrictions over its own installed profile. A matching denial in A still applies in B, even if both projects use the same local rule ID. The hook cannot infer every directory a script visits after it starts. Use native isolation for that boundary.

## File location and schema {#schema}

If a file tool names a working directory it will create, AWB looks for the worktree from the nearest existing parent. In enforce mode, an ambiguous path such as a dangling link blocks the call.

If you keep your home directory in Git, AWB skips your personal `.awb/config.yml` when loading repository policy, including hard links it can identify. If Windows cannot confirm the file identity, AWB validates the file as repository policy. User-only settings can then block the request in enforce mode. Keep project restrictions in a separate worktree file.

The loader reads up to 64 KiB from a regular file, including in a linked worktree. It rejects symlinks at `.awb` and `config.yml`, duplicate keys and rule IDs, YAML aliases, null values, and keys outside the subset below. With no repository file, the upstream policy applies.

| Key | Allowed value |
| --- | --- |
| `version` | Required integer `3`. |
| `policy.rules` | For an inherited ID, supply only `{id, decide}`. The decision can stay the same or tighten in the order `allow`, `ask`, `deny`. A change from `allow` to `ask` withholds the call when the hook cannot obtain approval. For a new ID, supply a complete rule with `id`, `action`, `when`, `decide: deny`, and `reason`. |
| `policy.max_auto_rework` | A nonnegative integer at or below the resolved cap. The loader validates the value. The repository setting does not control live retries. |
| `policy.thread_limits` | Positive integers for `list_limit`, `read_limit`, or `run_limit` at or below the upstream caps and built-in ceilings. Omitted fields inherit. In enforce mode, these limits inform the hook's advisories on covered T3 thread reads and lists. |

## Migration and runtime coverage {#runtime}

During migration, AWB also reads a version 1 `.awb.yml` at the worktree root. That format supports overrides of inherited rule IDs and has no `thread_limits` setting. When both files describe equivalent settings, AWB uses `.awb/config.yml`. A dry run warns about legacy use and reports conflicts if the files disagree.

Set `version: 3`, move top-level `rules` under `policy`, and commit the resulting `.awb/config.yml` and the removal of `.awb.yml`. Install and update leave tracked repository files to their maintainers. In enforce mode a covered call can be blocked when its repository policy is invalid, conflicting, or unsafe to load. See [hook coverage and audit records](./policy-hooks.md#live-settings).

## Try a repository rule {#dry-run}

AWB composes typed rules by ID, starting with distributed rules and then rules from the user config. A user rule can add an ID or tighten a distributed rule while preserving its action and equivalent conditions. Team files, fragments, and profiles do not define typed rules. The selected profile supplies the upstream settings for limits. The repository layer comes last and can only restrict.

To block new schedules by Managers in one worktree, start with the following rule in [your user config](./workers-config.md#files).

```yaml
policy:
  rules:
    - id: example-manager-schedule
      action: schedule.write
      when:
        senderRole: manager
        scheduleOperation: create
      decide: allow
      reason: Use the installed scheduling checks by default.
```

Save this restriction at the worktree root as `.awb/config.yml`.

```yaml
version: 3
policy:
  rules:
    - id: example-manager-schedule
      decide: deny
```

```sh
awb rules test --action schedule.write --repo . \
  --facts '{"senderRole":"manager","scheduleOperation":"create"}' --show-origin
```

Expect a `deny` decision. `--show-origin` prints the winning rule's location and the upstream decision it replaced. With enforcement enabled, the repository rule blocks covered create calls even when they pass the built-in scheduling checks.

## Rule contract {#rule-contract}

All conditions in a rule's `when` must match. A scalar checks equality. A nonempty list matches any listed value. Actions have defined facts and types. Validation rejects unknown fields or values, duplicate IDs, and empty condition maps or lists.

The strictest matching decision wins. The default is `allow`, which leaves the installed checks in force. The dry run reports the decision and a predicted effect separately. A matching `ask` or missing facts that could lead to a stricter decision produces an `unenforced` preview. On covered live calls in enforce mode, the hook blocks if it cannot satisfy a matching `ask` or verify facts required to rule out a stricter decision.

- `inbox.send` accepts `senderRole`, `senderThread`, `senderEnvironment`, `recipientRole`, `recipientThread`, `recipientEnvironment`, `sendMode`, and `messageKind`. The boolean facts are `toChief`, `intakeEnabled`, `hasFinalFooter`, `hasChiefReference`, and `hasValidEta`.
- `schedule.write` accepts `senderRole`, `senderThread`, `senderEnvironment`, and `scheduleOperation`. Operation values are `create`, `update`, `pause`, `run`, and `delete`.
- `agent.tool.invoke` accepts `senderRole`, `harness`, `tool`, `toolFamily`, `model`, and `provider`. Use exact normalized tool names such as `delegate_task`. The families are `file`, `shell`, `browser`, `delegation`, `mcp`, and `other`. Model and provider facts describe the explicit requested target where the hook can extract it. For recognized T3 model selections, `provider` is the provider instance ID.

### Dispatch demonstration {#dispatch-demo}

`awb rules test --action worker.dispatch --fixture demo --repo .` uses a built-in CLI fixture to demonstrate precedence. To see the decision tighten from `ask` to `deny`, add `{id: demo-worker-dispatch, decide: deny}` under `policy.rules` in a disposable worktree. Remove the demo entry before using the file for real policy. The fixture only prints its result.
