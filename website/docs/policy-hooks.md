---
title: Policy hook rules
description: Look up protected actions, Worker approval, and hook coverage across harnesses.
---

Use this reference to find which actions AWB checks and when a user must approve work. The checks apply when the harness sends a matching event to an installed hook.

## Tool checks and approval {#tool-checks}

| Check | Behavior |
| --- | --- |
| Protected branches | Blocks recognized shell commands that check out, commit to, or push local `main` or `master`. Work on a task branch. |
| GitHub polling | Blocks recognized polling such as GitHub CLI watch calls, `while` or `until` loops with `sleep`, and `for` loops with both `sleep` and `gh`. |
| Worker model and isolation | Checks the active [Worker ladder](./workers-config.md#default-tiers), required model selection, and tier isolation. T3 provider tiers use the configured provider instance and exact model. Read-only Workers are blocked from recognized edits and shell writes. |
| Approval-gated dispatch | L3 and other approval-required tiers need task-specific approval. For a denied dispatch, obtain approval and cite it on its own line in the brief as `L3 approval: <link to the approval>`. |
| Manager work | An unapproved Claude Manager or enrolled Codex Manager has a five-call limit on counted work per turn. The hook also blocks direct edits and recognized writes without Manager work approval. Delegate implementation to a Worker. |

The work-call limit can be configured with `policy.manager_turn_cap_mode: block|advisory` in `~/.agents/skills/workbench-personal/workers.yml` or a repository `.awb/config.yml`. The default is `block`; advisory allows overages, adds a short warning to hook context, and records each overage in the existing daily policy event log at `~/.local/state/agent-workbench/denials/`. Manager work approval suppresses the warning but not counting or logging. The separate edit and state-change gate remains active. Limits stay at five calls for Claude and enrolled Codex Managers and eight for Antigravity Managers.
| T3 observation | Bounds thread lists and reads using `policy.thread_limits`. Lists need `settled: false` or a nonempty `statuses` filter. Broad lists need `titleContains` or `statuses`, and subagent lists need `projectId`. Reads require `limit`. |
| Final questions | The Stop hook can send a reply back when it ends in a question the user should answer through the harness's question interface. |

The hooks classify supported tools and common shell patterns. Use the harness's native permissions and isolation for sandboxing. [Troubleshoot a denial](./troubleshooting.md#denials)

## Harness and platform coverage {#coverage}

- **Claude Code** registers a broad `PreToolUse` hook, a `Stop` hook, and selected post-tool checks. Claude can present native approval prompts for supported hook requests. For an approval-gated Worker dispatch, AWB checks the approval citation in the brief. Named Worker agents use their generated model configuration, and AWB rejects a separate model override for those agents.
- **Codex CLI** needs a supported version and [trusted hooks](./troubleshooting.md#codex-trust). Its PreToolUse registration lists specific tools, including shell commands, `apply_patch`, `spawn_agent`, and covered T3 calls. When a hook requests `ask`, the Codex adapter returns a denial and asks for human approval before retrying. Manager-specific restrictions apply to enrolled Codex sessions.
- **Antigravity CLI** needs an opted-in workspace hook. Install it with `awb install --antigravity --workspace PATH` and select the hook in Antigravity. The adapter applies covered shell and T3 checks and denies native subagent or workflow tools that bypass the Worker ladder.
- **Windows** Claude Code runs the Node hook in exec form. Codex uses Windows PowerShell for its hook command. Unapproved Managers and read-only Workers can use a limited set of literal shell reads. Use native read tools for compound or unrecognized commands. Manage private files through your Windows user profile's access controls.

For repository policy experiments and decision provenance, use [the rule dry run](./repository-config.md#dry-run).
