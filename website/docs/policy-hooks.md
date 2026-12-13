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
| Usage and workload | GitHub wait patterns and Manager turn counts can warn. The advisory count is five work calls for Claude and enrolled Codex Managers and eight for Antigravity Managers. Model inheritance, persistent automation, and schedule and launch usage produce monitoring signals. Use actual usage for cost and capacity decisions. |
| Routine work | Edits, shell writes, model/provider and effort preferences, T3 read bounds, routing, and footer format are defaults. Routine Manager work needs only the harness's own permissions. T3 validates its tool inputs. The Stop hook can remind a Manager to keep a WB_MSG footer in a send. |

The shell checks recognize common command forms. Use native sandboxing, reviewed tool permissions, and forge protections for commands and tools outside the hook's coverage. [Troubleshoot a denial](./troubleshooting.md#denials)

For POSIX heredocs, the hook treats recognized `cat`, Codex, and `gh pr create --body-file -` input as data and checks scripts fed to shell interpreters. It also checks substitutions in unquoted heredocs and commands after the closing delimiter. Git checks use local metadata. An earlier command that can change the working directory, refs, or tracking configuration can leave a later push or reset unresolved. A named fetch with the conventional remote-tracking refspec preserves the checked-out branch check for `git reset --mixed HEAD`. For a push, an explicit remote and destination can resolve the ambiguity when the hook can still verify the remote configuration.

The hook checks each recognized Codex invocation in a shell call and each thread in a T3 batch. Approval for a protected model belongs in that invocation's brief or that thread's prompt. When a T3 launch inherits its model, the hook checks the caller's recorded model.

An eligible Worker can request a fresh incognito tab for a public URL. Later preview calls require a verified browser assignment because implicit tab selection can fall back to another session's tab. An enrolled Manager can browse within the session's native permissions, subject to the private-profile checks.

## Registered job admission {#job-admission}

On a host with jobs registered in `policy.one_shot_jobs`, the hook can block a recognized direct `systemd-run` call. An eligible T3 Worker can run an unexpired job registered for that host and parent thread using a standalone foreground `agent-workbench ops run-once <job-id>` call. The runner uses the registered command, applies its CPU quota and timeout, and applies thermal checks on hosts configured for them.

Follow your team's host placement and resource rules independently. Before heavy work near a live service or a bulk transfer between hosts, check the network path, including any shared relays, and which services could be affected. Use host and network controls for general shell and transfer limits. The hook checks only the job and tool calls it recognizes.

## Policy event records {#event-records}

The hook appends JSON Lines to `$AGENT_WORKBENCH_STATE_HOME/agent-workbench/denials/YYYY-MM-DD.jsonl`. The state root falls back to `XDG_STATE_HOME` and then `~/.local/state`. The filename uses the UTC date in `time`. A call records each matched advisory rule and group once. A blocked call records the first hard decision alongside any advisories.

| Field | Meaning |
| --- | --- |
| `time` | UTC ISO 8601 timestamp. |
| `host` | Existing harness field, for example `claude`, `codex`, `antigravity`, or `copilot`. |
| `machine` | Local operating system hostname. |
| `lane` | Existing workspace-derived lane label or `null` when unavailable. |
| `rule` | Stable rule ID. Mixed rules have distinct IDs at their protected and advisory branches, such as `protected-branch` and `protected-branch-push`. |
| `group` | `hard`, `monitored`, or `default`. Retired checks emit no event. |
| `outcome` | `block`, `warn`, or `override`. A warning can be recorded without a user-facing message. |

Records may also carry existing tool, role, model, call ID, version, or counter metadata. They exclude prompts, command text, tool arguments, message bodies, and reasons. Logging is best-effort. Hard records retain their existing shape and count as denials in `awb status`. Advisory records carry the legacy `decision: "would-deny"` marker so existing readers skip them. Older records can lack the new fields. Use `group` and `outcome` to read new records and tolerate legacy record types.

| Group | Built-in rule IDs |
| --- | --- |
| Hard | `protected-branch-push`, `protected-branch-reset`, `force-push`, `protected-config-write`, `github-jq-secret`, `reviewer-isolation`, `l3-approval`, `worker-config`, `worker-sandbox`, `share-safety`, `manager-turn-grant`, `read-only-worker`, `worker-secret`, `worker-environment-link`, `one-shot-job`, `one-shot-state`, `host-job-admission`, `exception-state`, `worker-send-mode`, `antigravity-ask-question`, `ostrom-connect`, `browser-profile`, `browser-grant`, `browser-evaluate`, `browser-tab`, `browser-url`, `browser-profile-switch`, `browser-state` |
| Monitored | `github-polling`, `worker-config-unavailable`, `thread-launch-authority`, `schedule-authority`, `manager-work-limit`, `inherited-model`, `worker-persistent-automation`, `unknown-automation`, `policy-error`, `node-runtime` |
| Default | `protected-branch`, `github-api-shape`, `delegation-model`, `delegation-tier`, `delegation-isolation`, `worker-effort`, `thread-launch`, `schedule`, `browser-manager`, `manager-edit`, `manager-shell-write`, `manager-share-path`, `model-override`, `native-subagent`, `pr-watch-target`, `pr-watch-status`, `worker-automation`, `chief-inbox`, `chief-routing`, `chief-routing-failover`, `wb-msg-footer`, `ostrom-checkpoint`, `thread-observation` |

A configured direct inbox failover records `decision: "exception-used"` after the queue check and a successful footer rewrite. If the audit write fails, the hook blocks the send under `chief-routing-failover`.

Repository dry-run outcomes can use repository-defined rule IDs. Repository configuration diagnostics still use legacy `decision: "repository-warning"` records with a warning code and, when available, the file basename. Auditors should accept these rows without `rule`, `group`, or `outcome` fields. `awb status` excludes them from denial counts.

## Harness and platform coverage {#coverage}

- **Claude Code** registers a broad PreToolUse hook, turn setup, a footer reminder at Stop, and selected post-tool checks.
- **Codex CLI** needs [trusted hooks](./troubleshooting.md#codex-trust). Its PreToolUse matchers cover shell commands, patches, spawning agents, and the registered T3 tools, including wrapped calls. The adapter denies a protected action if it cannot establish the required approval.
- **Antigravity CLI** needs the opt-in workspace hook. The adapter applies covered shell, native tool and T3 checks, and returns safe argument changes through `overwrite`.
- **Copilot CLI** offers opt-in protection for recognized shell Git operations. Malformed hook envelopes remain protocol errors.
- **Windows** uses PowerShell for supported shell events. A read-only Worker can use a limited group of recognized reads. The share CLI requires POSIX file permissions.

For repository policy experiments and decision provenance, use [the rule dry run](./repository-config.md#dry-run).
