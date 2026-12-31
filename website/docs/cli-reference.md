---
title: CLI reference
description: Look up awb commands, status fields, and exit codes.
---

`npm install -g @onsager/awb` provides both `awb` and `agent-workbench`. Use `awb --help` for the command list and `awb help COMMAND` for command-specific options.

## Commands {#commands}

| Command | What it does |
| --- | --- |
| `awb setup` | Installs embedded public skills, applies shared instructions, registers hooks, and trusts managed Codex hooks. |
| `awb install` | Applies embedded public skills and local settings. Use `awb install --recover` to recover an interrupted install. |
| `awb update` | Reapplies the current release’s embedded public skills and managed setup. |
| `awb upgrade` | Reviews and applies a [pinned upgrade](./upgrade-rollback.md#operator-upgrade) on Linux, and supports recovery and rollback. |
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
| [`awb rules test`](./repository-config.md#dry-run) | Evaluates typed rules and their source precedence as a dry run. |
| `awb policy schema` | Prints the JSON Schema for agent policies. |
| `awb policy check [FILE [RESTRICTION...]]` | Checks a draft and reports roles, configured runs, targets and the policy digest. Defaults to `$AWB_HOME/agents.yml` or `~/.awb/agents.yml`. |
| [`awb policy guard [--t3-run RUN_ID] HARNESS ROLE WORKSPACE FILE [RESTRICTION...]`](./policy-hooks.md#declarative-guard) | Prints a Unix file filter. Optionally restrict it to [one T3 Worker run](./policy-hooks.md#t3-run-guard) in Claude or Codex. |
| `awb mode legacy` or `awb mode shadow` | Sets the lane identity mode. |
| [`awb decide`](./decide-config.md) | Reads a JSON item or array on stdin and returns advisory choices as JSON. |
| `awb escalate` | Team feature for reporting a decision or blocker. |
| `awb share` | Team feature for transferring files through configured private storage. |
| `awb triage` | Team feature for reporting local Claude prompt triage. |
| `awb version` or `awb --version` | Prints the Rust runtime version. |

Use `awb install --home PATH` or the corresponding option on other installer commands to select an existing home directory.

Both `awb` and `agent-workbench` can read the rule inventory offline before setup. `--json` returns an array for `list` or a single object for `show`. An unknown ID exits with status `2`. Inventory reads leave installation files and hook audit logs unchanged.

AWB hooks reserve changes to policy, trust, lane identity mode, and the installed runtime for the operator. Run rule inventory commands and help with literal arguments. When invoking the CLI through `npm exec`, place `--` before the AWB command and its arguments, as in `npm exec --package @onsager/awb -- awb rules list --json`.

## Cleanup scope {#cleanup-scope}

`awb prune --repo PATH` previews candidates. Bulk `--apply` queries PRs again and recalculates eligibility across the repository. It can delete newly eligible worktrees or branches that were absent from the preview and never reviewed. On Linux it can also prune stale worktree registrations.

For any worktree or branch cleanup, including after a merge or across the repository, preview first. Review each affected path, including tracked changes and untracked and ignored files. Verify delivery, current use, references, and that each target can be safely removed within the authorized scope. Use Git operations that name each verified worktree or branch individually.

## Status and trust {#status-and-trust}

`awb status --verbose` shows `Setup: applied` for a verified setup and reports trust per Codex hook. `awb status --json` includes `setup_state`, `installed_release`, `available_release`, `codex_trust`, and `pending_recovery`.

With the default Codex home, `awb setup`, `awb install`, and `awb update` automatically trust AWB-managed Codex hooks. If any remain untrusted, [check the trust records](./troubleshooting.md#codex-trust) before using `awb trust`. On failure, `awb trust` exits with status `1` and reports the AWB hooks still untrusted or unverifiable.

## Exit codes and Linux thermal operations {#exit-codes}

- `0` means success, including help and version.
- `1` indicates an operational failure such as missing setup files for a command that needs them.
- `2` indicates a usage error such as an unknown top-level command or a missing option value.
- Thermal operations require Linux, a supported sysfs temperature sensor, `flock`, and `setsid`. The optional logger uses user systemd. Thermal codes include `64` for invalid usage, `69` for unsupported platform or sensor, `75` for a thermal limit or failed temperature reading, and `124` for the gate’s time limit. A normally completed gated command returns its own exit status.

To remove AWB, follow the [uninstall steps](./upgrade-rollback.md#uninstall).
