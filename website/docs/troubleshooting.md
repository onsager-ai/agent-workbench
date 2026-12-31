---
title: Troubleshooting
description: Read setup status, review Codex hook trust, and diagnose policy events.
---

When a hook blocks an action, follow its denial message.

## Read status {#status}

Run `awb status` only with the default Codex home (`~/.codex`) to check setup and hook trust. If `CODEX_HOME` points elsewhere, skip the managed status and setup commands and keep your current setting. In a Codex session using the custom home, `/hooks` shows only hooks already registered there.

```sh
awb --version
awb status
awb status --json
```

| Signal | What to check |
| --- | --- |
| `setup_state` is `missing` | Run [setup](./install.md) with the default Codex home. |
| `setup_state` is `stale` or `partial` | Compare the applied setup, runtime and managed launchers. See [upgrade recovery](./upgrade-rollback.md#recover) before changing an edited or missing file. |
| `runtime` | Contains the entry point used, the runtime path and version, the invoking npm package version, and ordered PATH candidates for both launcher names. A shadowed candidate comes later on PATH. Shell aliases, functions and command caches can affect the shell's choice. |
| `hook_runtime`, `codex_hook_identity`, `codex_trust` | Hook file paths and SHA-256 identities, Codex registration keys and hashes, and the current native trust state. The hook file can change while the same native registration stays trusted. |
| `installed_release`, `available_release` | These are the release that last applied setup and the release of the running setup code. Older records can have a null `installed_release`. The `installed_version` and `available_version` fields describe the setup state version. |
| `resolved_workers` is invalid, missing, edited, or outdated | Fix any reported YAML error or missing distributed source, check the effective values with `awb workers --cwd PATH`, then run `awb install` to regenerate the managed configuration. |
| Native settings or hooks show a conflict | Review the affected file and the reported setting. Resolve conflicting overrides or edits to the managed entry and rerun `awb install`. |
| `policy_rules_drift` is `drift` | The distributed or compiled typed rules differ from their saved reference. Check your installed skill and reapply a known configuration. `unknown` means there is no usable reference for comparison. |

If `awb` resolves to another tool, use the `agent-workbench` launcher. Follow the PATH hint shown during setup if neither launcher resolves.

## Resolve configuration errors {#config-errors}

| Error | What to do |
| --- | --- |
| `AWB_HOME must be an absolute path` | Set it to an absolute directory or unset it to use `~/.awb`. An explicit `--home PATH` selects `PATH/.awb`. |
| `conflicting setting` or `conflicting decision keys` during install or update | Reconcile the values or move the superseded legacy file aside after checking its contents. See [migration](./upgrade-rollback.md#config-migration). |
| `could not open decision key` or a key ownership or mode error | Restore the file named in the error. On POSIX it must belong to the current user and have mode `0600`. On Windows, [restrict access with icacls](./decide-config.md#config). Rerun the command that failed. |

## Review Codex hook trust {#codex-trust}

Codex CLI 0.141 or newer supports AWB hooks. AWB registers and automatically trusts the hooks it manages in the default Codex home. In `awb status --json`, confirm that `setup_state` is `applied` and each managed hook in `codex_trust` is `trusted`.

If a registered hook remains untrusted, check `awb status --verbose`. AWB preserves edited trust records. Review any conflicting registration or trust record and verify the hook command. You can approve individual hooks in `/hooks` or run `awb trust` to approve AWB-managed hooks without another prompt. Conflicts block the trust write. Resolve the reported issue, check status again, and start a new Codex session.

If `CODEX_HOME` points elsewhere, keep that setting and skip `awb trust`. In that session, `/hooks` shows only hooks already registered in the custom home.

## Diagnose repository policy

Use the [typed rule dry run](./repository-config.md#dry-run) from the affected worktree for detailed configuration diagnostics. It warns when reading a legacy `.awb.yml` by itself or alongside an equivalent `.awb/config.yml`. If the files disagree, reconcile them in `.awb/config.yml` and remove the legacy file in a repository commit. If Git discovery times out, the dry run warns that it skipped the repository layer.

For a live `configured-rule` denial, check the hook message and installed mode. The hook can block a covered call when a restriction matches, required facts are missing, or the enforced policy cannot be verified. Inspect the nearest worktree's repository file and the trusted settings used to compile the bundle. Use the [mode rollback steps](./workers-config.md#typed-rule-rollout) if you need to return to preview.

## Read warnings and defaults

`github-polling` and `manager-work-limit` are advisories. If a GitHub polling advisory is unexpectedly absent, check the compiled [agent policy setting](./workers-config.md#team-policy). For CI, check status once, then use your harness's PR watch tool or wait for CI's notification. Routine Manager edits and shell writes follow the harness's native permissions. The hook can record when a call departs from the default practice.

## Resolve a denial {#denials}

Read the exact hook message first. AWB records policy rule events by UTC date under `agent-workbench/denials/YYYY-MM-DD.jsonl` in its state root. It uses `AGENT_WORKBENCH_STATE_HOME`, then `XDG_STATE_HOME`, then `~/.local/state`. In new records, `group: hard` and `outcome: block` identify a denial. Use `rule` to identify the check. One call can record an advisory and a denial. For older records, `awb status` still excludes the legacy `decision` values `would-deny`, `repository-warning`, and `exception-used` from denial counts. [Policy event records](./policy-hooks.md#event-records)

| Denial | Next step |
| --- | --- |
| `protected-branch-push`, `protected-branch-reset`, or `force-push` | Work on a task branch based on `origin/main` or your repository's remote default branch. Use the repository's authorized workflow for integration or history rewrites. |
| `l3-approval` | Use a configured tier that fits the task. If the selected tier requires approval, get task-specific approval and cite it as `L3 approval: <link to the approval>` in the brief. |
| `worker-config` | Check the effective profile with `awb workers --cwd PATH`. If the compiled config or generated agent is missing or stale, run `awb install` only with the default Codex home. |
| `read-only-worker` or `reviewer-isolation` | Ask a read-only Worker to report findings in its reply using shared isolation. Assign any edits to a write-enabled Worker. |
| `one-shot-job` or `host-job-admission` | Check the job registration, host, expiry, and parent thread. Have an eligible T3 Worker use the standalone foreground runner for that job. See [registered job admission](./policy-hooks.md#job-admission). |

See the [policy hook reference](./policy-hooks.md) for tool coverage and differences between harnesses.
