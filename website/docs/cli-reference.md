---
title: CLI reference
description: Look up awb commands, status fields, and exit codes.
---

import {Step, Steps} from '@site/src/components/DocsBlocks';

`npm install -g @onsager/awb` provides both `awb` and `agent-workbench`. Use `awb --help` for the command list and `awb help COMMAND` for command-specific options.

## Commands {#commands}

| Command | What it does |
| --- | --- |
| `awb setup` | Downloads public skills, applies shared instructions, and registers hooks. |
| `awb install` | Applies the skills and settings already on disk. |
| `awb update` | Refreshes installed skills and reapplies setup. Update the CLI separately with [npm](./upgrade-rollback.md#upgrade). |
| `awb upgrade` | Reviews and applies a pinned upgrade to an existing Linux installation. |
| `awb status [--json] [--verbose]` | Reports managed setup, hooks, and Codex trust. |
| `awb lanes [--cwd PATH] [--json]` | Lists open pull requests and local worktrees. |
| `awb trust` | Records trust for AWB-installed Codex hooks without a prompt. |
| `awb uninstall` | Removes managed setup and preserves user-authored content. |
| `awb workers [--cwd PATH]` | Shows the effective Worker configuration. |
| `awb prune --repo PATH [--json]` | Previews eligible local worktrees and branches for the selected repository. |
| `awb ops thermal` | Shows thermal operations. `now` checks temperature, `gate` runs a command under thermal limits, `status` reports status, and `install` or `uninstall` manages the optional logger. |
| `awb ops run-once JOB` | Runs a configured operation once on Linux with user systemd and a cgroup v2 CPU quota. |
| `awb rules list [--json]` | Lists shipped policy checks and their local modes. |
| `awb rules show ID [--json]` | Describes the checks for one rule. |
| `awb rules test` | Evaluates repository policy rules as a dry run. |
| `awb mode legacy` or `awb mode shadow` | Sets the lane identity mode. |
| [`awb decide`](./decide-config.md) | Reads a JSON item or array on stdin and returns advisory choices as JSON. |
| `awb escalate` | Team feature for reporting a decision or blocker. |
| `awb share` | Team feature for transferring files through configured private storage. |
| `awb triage` | Team feature for reporting local Claude prompt triage. |
| `awb version` or `awb --version` | Prints the launcher version. |

Place `--home <path>` before the command to select a home directory. The npm launcher accepts `--skills-cmd <command>` for `setup`. An alternate-home update requires that option on the installed Workbench script (`workbench.mjs`).

Both `awb` and `agent-workbench` can read the rule inventory offline before setup. `--json` returns an array for `list` or a single object for `show`. An unknown ID exits with status `2`. Inventory reads leave installation files and hook audit logs unchanged.

AWB hooks reserve changes to policy, trust, lane identity mode, and the installed runtime for the operator. Run rule inventory commands and help with literal arguments. When invoking the CLI through `npm exec`, place `--` before the AWB command and its arguments, as in `npm exec --package @onsager/awb -- awb rules list --json`.

## Cleanup scope {#cleanup-scope}

`awb prune --repo PATH` previews candidates. Bulk `--apply` queries PRs again and recalculates eligibility across the repository. It can delete newly eligible worktrees or branches that were absent from the preview and never reviewed. On Linux it can also prune stale worktree registrations.

For any worktree or branch cleanup, including after a merge or across the repository, preview first. Review each affected path, including tracked changes and untracked and ignored files. Verify delivery, current use, references, and that each target can be safely removed within the authorized scope. Use Git operations that name each verified worktree or branch individually.

## Status and trust {#status-and-trust}

`awb status --json` includes `installed_release`, `available_release`, the legacy `installed_version` and `available_version` fields, `codex_hooks`, and `codex_trust`. Older setup state may report `installed_release: null`.

With the default Codex home, `awb setup`, `awb install`, and `awb update` automatically trust AWB-managed Codex hooks. If any remain untrusted, [check the trust records](./troubleshooting.md#codex-trust) before using `awb trust`. On failure, `awb trust` exits with status `1` and reports the AWB hooks still untrusted or unverifiable.

## Exit codes and Linux thermal operations {#exit-codes}

- `0` means success, including help and version.
- `1` indicates an operational failure such as missing setup files for a command that needs them. Setup also passes through failures from its child processes.
- `2` indicates a usage error such as an unknown top-level command or a missing option value.
- Thermal operations require Linux, a supported sysfs temperature sensor, `flock`, and `setsid`. The optional logger uses user systemd. Thermal codes include `64` for invalid usage, `69` for unsupported platform or sensor, `75` for a thermal limit or failed temperature reading, and `124` for the gate’s time limit. A normally completed gated command returns its own exit status.

To remove AWB, follow the [uninstall steps](./upgrade-rollback.md#uninstall).
