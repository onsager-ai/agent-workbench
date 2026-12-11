---
title: CLI reference and rollback
description: Look up awb commands, status fields, exit codes, and the full rollback procedure.
---

import {EndpointBar, Step, Steps} from '@site/src/components/DocsBlocks';

Use `awb --help` for the command list and `awb help COMMAND` for command-specific options. The compatibility launcher is `agent-workbench`.

<EndpointBar />

## Commands {#commands}

| Command | What it does |
| --- | --- |
| `awb setup` | Downloads the public skills and applies user-level setup. |
| `awb install` | Applies or refreshes setup from already-installed skills. |
| `awb update` | Refreshes installed skills and reapplies setup. |
| `awb status [--json] [--verbose]` | Reports managed setup, hooks, and Codex trust. |
| `awb lanes [--cwd PATH] [--json]` | Lists open pull requests and local worktrees. |
| `awb trust` | Reviews Codex hooks and asks before recording trust for managed entries. |
| `awb uninstall` | Removes managed setup and preserves user-authored content. |
| `awb workers [--cwd PATH]` | Shows the effective Worker configuration. |
| `awb prune [--repo PATH] [--json]` | Reports eligible local worktrees and branches. Add `--apply` to remove them. |
| `awb ops thermal` | Shows thermal operations. `now` checks temperature, `gate` runs a command under thermal limits, `status` reports status, and `install` or `uninstall` manages the optional logger. |
| `awb ops run-once JOB` | Runs a configured operation once on Linux with user systemd and a cgroup v2 CPU quota. |
| `awb rules test` | Evaluates repository policy rules as a dry run. |
| [`awb decide`](./decide-config.md) | Reads a JSON item or array on stdin and returns advisory choices as JSON. |
| `awb escalate` | Team feature for reporting a decision or blocker. |
| `awb share` | Team feature for transferring files through configured private storage. |
| `awb triage` | Team feature for reporting local Claude prompt triage. |
| `awb version` or `awb --version` | Prints the launcher version. |

Place `--home <path>` before the command to select a home directory. The npm launcher accepts `--skills-cmd <command>` for `setup`. An alternate-home update requires that option on the installed Workbench script (`workbench.mjs`).

## Status and trust {#status-and-trust}

`awb status --json` includes `installed_release`, `available_release`, the legacy `installed_version` and `available_version` fields, `codex_hooks`, and `codex_trust`. Older setup state may report `installed_release: null`.

Review and approve Codex hooks yourself using `/hooks` or run `awb trust` explicitly. Use `/hooks` for a custom Codex home.

## Exit codes and Linux thermal operations {#exit-codes}

- `0` means success, including help and version.
- `1` indicates an operational failure such as missing setup files for a command that needs them. Setup also passes through failures from its child processes.
- `2` indicates a usage error such as an unknown top-level command or a missing option value.
- Thermal operations require Linux, a supported sysfs temperature sensor, `flock`, and `setsid`. The optional logger uses user systemd. Thermal codes include `64` for invalid usage, `69` for unsupported platform or sensor, `75` for a thermal limit or failed temperature reading, and `124` for the gate’s time limit. A normally completed gated command returns its own exit status.

## Roll back the installation {#rollback}

<Steps>
<Step number={1} title="Remove the optional Linux logger">

Run only if enabled. Existing temperature logs are retained.

```sh
awb ops thermal uninstall
```

</Step>
<Step number={2} title="Remove managed setup">

This rolls back managed instructions, settings, and hooks while preserving your own edits.

```sh
awb uninstall
```

</Step>
<Step number={3} title="Remove the distributed AWB skills">

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

</Step>
<Step number={4} title="Remove the global npm package">

Run if you installed the npm package globally.

```sh
npm uninstall -g @onsager/awb
```

</Step>
</Steps>
