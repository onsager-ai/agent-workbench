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

An eligible Worker can open a fresh incognito tab for public browsing. Follow-up calls need the explicit `tabId` confirmed by the native open result for that caller. Worker status and tab-list calls are blocked because T3 can include information about other tabs in the thread.

When bot profiles are configured, Managers open an explicit profile in a fresh tab. A bot profile requires a current grant at open and on every follow-up. After opening a bot profile, use a fresh session to switch profiles. Claude Code and Codex can record the native open result. The Antigravity adapter runs a pre-tool hook, so it allows eligible fresh opens and blocks follow-ups that need a confirmed tab ID.

## Policy event records {#event-records}

The hook appends JSON Lines to `$AGENT_WORKBENCH_STATE_HOME/agent-workbench/denials/YYYY-MM-DD.jsonl`. The state root falls back to `XDG_STATE_HOME` and then `~/.local/state`. The filename uses the UTC date in `time`. Each matched rule outcome is a separate record, so a warning and a later block can appear for one call.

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

When a configured direct inbox failover is recorded, its default event keeps the legacy `decision: "exception-used"` marker. Repository dry-run records can use repository-defined rule IDs.

## Harness and platform coverage {#coverage}

- **Claude Code** registers a broad PreToolUse hook, turn setup, a footer reminder at Stop, and selected post-tool checks.
- **Codex CLI** needs [trusted hooks](./troubleshooting.md#codex-trust). Its PreToolUse matchers cover shell commands, patches, spawning agents, and the registered T3 tools, including wrapped calls. The adapter denies a protected action if it cannot establish the required approval.
- **Antigravity CLI** needs the opt-in workspace hook. The adapter applies covered shell, native tool and T3 checks, and returns safe argument changes through `overwrite`.
- **Copilot CLI** offers opt-in protection for recognized shell Git operations. Malformed hook envelopes remain protocol errors.
- **Windows** uses PowerShell for supported shell events. A read-only Worker can use a limited group of recognized reads. The share CLI requires POSIX file permissions.

For repository policy experiments and decision provenance, use [the rule dry run](./repository-config.md#dry-run).
