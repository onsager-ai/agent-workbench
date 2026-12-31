---
title: Upgrade, roll back, or uninstall
description: Refresh managed setup, apply a pinned Linux upgrade, recover, or uninstall.
---

Refresh the installed release, use a verified Linux platform archive to change releases, or uninstall while keeping your personal instructions.

## Request a stable upgrade on an enrolled Linux host {#request-upgrade}

Run `awb request-upgrade` to queue the latest official stable release for the next maintenance window. Repeating the command leaves one pending request. The command accepts no options. A queued request leaves the running installation unchanged.

An administrator must first [enroll the host](https://github.com/onsager-ai/agent-workbench/tree/main/docs/examples/enrolled-upgrades). A separate account checks the GitHub release and npm package, including the Linux executable in both archives. Once sessions are drained, the maintenance service verifies its host authorization and uses the existing upgrade journal. It can reconcile only the exact legacy hook identities recorded at enrollment. Other trust conflicts stop the upgrade. Check `awb status --verbose` after maintenance.

## Update the launcher and skills {#upgrade}

:::note[Before updating or rolling back]
Managed setup requires the default Codex home (`~/.codex`) for the `setup`, `install`, `update`, `status`, `trust`, and `uninstall` commands on this page. If `CODEX_HOME` points elsewhere, keep your current setting and stop before updating or rolling back managed setup. In a Codex session using the custom home, you can use `/hooks` to review only hooks already registered there.
:::

Use the [fresh install guide](./install.md#install) for a new installation. The npm package uses a small JavaScript launcher to select the bundled Rust executable and its matching embedded public skills. It provides both `awb` and `agent-workbench`.

On a configured host, `awb update` reapplies the current release’s embedded public skills, instructions, hooks, and settings. It automatically trusts AWB-managed Codex hooks. Keep the active npm package in place and use the pinned procedure below for a supported cross-release upgrade.

```sh
awb update
awb status --verbose
awb status --json
```

Confirm `Setup: applied` (`setup_state: "applied"` in JSON) and `trusted` for each managed Codex hook. [Check the trust records](./troubleshooting.md#codex-trust) if any still need attention. Open a new session to pick up the changes.

Follow the [rule mode rollout and rollback steps](./workers-config.md#typed-rule-rollout) to check your installed version and rule catalog before adding `policy.rule_mode` or `policy.agent_policy`. On a supported release, the installed mode stays in preview until a trusted user or team explicitly enables enforcement.

### Check for older launchers

On POSIX, check the paths your shell selects.

```sh
command -v awb
command -v agent-workbench
npm prefix -g
```

On Windows, use PowerShell.

```powershell
Get-Command awb, agent-workbench -All
npm prefix -g
```

Use the verified installed release for status and setup changes. In `awb status --verbose`, check the registered executable and the paths reported for both aliases.

## Apply pinned public and personal skills {#pinned-skills}

Use the platform archive that matches the full public source commit. If a personal skill is configured, keep its installed immutable commit. AWB verifies these inputs during the [Linux operator upgrade](#operator-upgrade).

## Upgrade an existing Linux installation with review and recovery {#operator-upgrade}

Use a separately verified Linux platform archive (for example, the release asset `awb-linux-x64.tgz` for `@onsager/awb-linux-x64`). On macOS and Windows, plan a manual transition because `awb upgrade` requires Linux. Keep the configured installation intact until you have a migration plan.

Close agent sessions and pause other setup or configuration changes. Run from a separate interactive operator terminal using the installed account. The active npm prefix and managed files must be user-owned, within the selected home, and on the journal’s filesystem. Use a distinct npm prefix from `~/.local` and keep third-party launchers out of the selected PATH.

During Linux preflight, existing directories below the selected home leading to managed paths, including the existing npm prefix, must be real directories (not symlinks) owned by the installed account with no group or other write bits. Modes such as `0755` or `0700` meet this parent mode check, while `0775` fails even under a `0700` home directory. The upgrade journal directory (`~/.local/state/agent-workbench/upgrade`) and its transaction work directories require exact mode `0700`. If preflight stops on a path, review that specific directory instead of running recursive permission changes.

Set `TARGET_ARCHIVE` to the absolute archive path, `TARGET_SHA256` to its independently obtained checksum, `ACTIVE_PREFIX` to the absolute npm prefix, and `PUBLIC_COMMIT` to the target’s full public source commit. Keep the temporary bootstrap prefix until you’ve confirmed the result.

```sh
bootstrap=$(mktemp -d)
printf '%s  %s\n' "$TARGET_SHA256" "$TARGET_ARCHIVE" | sha256sum --check
```

Continue only after the checksum matches. If the active package differs from the target, include `--previous-package` with its exact original archive. This applies to the universal `@onsager/awb` package, including legacy releases such as v0.3.5. Supply `--manifest PATH` if the target archive lacks embedded source metadata matching the public commit. If the installed public Skills lock lacks an immutable commit, supply `--previous-public COMMIT` with the verified installed revision. If a personal skill is configured, pass `--personal COMMIT` with its installed immutable pin. An explicit `--previous-personal COMMIT` must match that pin. Add `--home HOME` to select a different home, if needed.

```sh
npm install -g --prefix "$bootstrap" --ignore-scripts "$TARGET_ARCHIVE"
"$bootstrap/bin/awb" upgrade --npm-prefix "$ACTIVE_PREFIX" \
  --package "$TARGET_ARCHIVE" --sha256 "$TARGET_SHA256" --public "$PUBLIC_COMMIT"
```

Review the plan and any Codex approval prompts before typing the displayed `apply` command. A change to a Codex hook registration's trust key or hash requires review even when the hook executable path stays the same. Drift invalidates the plan. Repeating an already applied plan reports a no-op. Use `awb status --verbose` or `awb status --json` to confirm setup is applied and managed Codex hooks are trusted before starting new sessions.

After an interruption, recover from the operator terminal using the verified bootstrap. The next upgrade also recovers first. If recovery reports an edited file, keep a copy of the edit, reconcile it against the recorded versions, and rerun recovery.

```sh
"$bootstrap/bin/awb" upgrade --recover
```

To reverse a completed native upgrade, review and apply the rollback plan. Use `--home HOME` with recovery or rollback if you selected a different home during the upgrade.

```sh
awb upgrade --rollback
```

## Migrate older configuration {#config-migration}

With the default Codex home, `awb install` and `awb update` migrate user-owned settings to [the user config directory](./workers-config.md#files), normally `~/.awb`. For the selected home, they look for these files.

| Legacy source | What is imported |
| --- | --- |
| `~/.config/agent-workbench/workers.yml` | Worker settings. For the current home, an absolute `XDG_CONFIG_HOME` changes this source to `$XDG_CONFIG_HOME/agent-workbench/workers.yml`. |
| `~/.config/agent-workbench/operator.json` | `personalSkill` becomes `personal_skill`. If the old file still has `thermalHosts`, move those values to `policy.one_shot_thermal_hosts` in the user YAML and remove the obsolete JSON field before retrying. |
| `~/.config/agent-workbench/decide.json` | The endpoint and model go into `config.yml`. The key goes into `decide.key` for a new `decide` section. |

On the first migration, AWB fills missing settings and accepts matching values. If settings differ, migration stops before writing the config or key and reports the two paths and the conflicting setting. Back up both files and reconcile the named value, or move the legacy file aside if the new file already has all the settings you want from that source. For a key conflict, check which credential you intend to use and make the retained source and the referenced key agree, or move the legacy decision file aside. Then rerun the command. The legacy files stay available for downgrade.

AWB writes a new key before publishing the YAML. If interrupted after writing the key, the next run reuses it when its contents and file checks match. If the YAML already has a `decide` section and the referenced key is missing, restore the key at the reported path with the [required permissions](./decide-config.md#config), then rerun install or update. When legacy decision settings are still being imported, the restored key must match the legacy credential.

After a successful import, AWB records completion in `~/.local/state/agent-workbench/config-v3-migrated` for the selected home. Future installs and updates skip the legacy files even if you remove settings from the YAML. Uninstall keeps `config.yml`, the key, and the completion record.

### Migrate a team or repository config {#tracked-config}

Before migrating a team skill, back up the current files and run `awb workers` to capture the effective settings.

1. In the team skill, rename `workers.yml` to `config.yml` and the entire `workers.d/` directory to `config.d/`. Include any local fragments.
2. Change each existing `version: 2` to `version: 3`. Fragments without a version can stay that way. Replace YAML aliases with the values they reference because v3 rejects aliases.
3. Run `awb workers` again in the same working directory and compare the settings. If both layouts are present, AWB compares the merged settings and reports any conflict. Resolve differences before moving the old files out of the skill directory to clear legacy warnings.
4. As the operator, run `awb install` in your terminal to refresh the recorded paths. Confirm `Setup: applied` with `awb status --verbose`.

For repository configuration, follow the [repository transition steps](./repository-config.md#runtime).

## Recover an earlier configuration {#recover}

Use the following AWB commands only with the default Codex home.

If a Worker configuration change caused the problem, restore the previous settings in your user `config.yml` and run `awb install`. After an interruption, use `awb status --json` from the verified installed release. If it reports a pending installation rollback, run the following command. For an interrupted upgrade, use the [Linux upgrade recovery steps](#operator-upgrade).

```sh
awb install --recover
```

`awb uninstall` rolls back AWB-managed setup and retains private edits and backups. Backups are historical snapshots. Recover individual settings from them after reviewing their contents.

## Downgrade to the legacy configuration format {#downgrade}

1. If you applied managed setup, run `awb uninstall` with the current launcher and its matching skills still installed, using the default Codex home (`~/.codex`). If `CODEX_HOME` points elsewhere, keep that setting and stop with the skills and launcher still installed.

   Continue only after managed uninstall succeeds, or if you installed only skills and never applied managed setup. If you applied managed setup and uninstall is skipped, reports a no-op, or fails, stop and keep the skills and launcher. Keep `config.yml`, `decide.key` (or your configured key file), and the migration record.
2. Restore any legacy files you moved. Use the default or absolute XDG legacy location listed [above](#config-migration) for `workers.yml` and the selected home's `~/.config/agent-workbench` for `operator.json` and `decide.json`. On POSIX set `decide.json` to mode `0600`. On Windows, give only the owning account access, using the [Windows key steps](./decide-config.md#config) for that file.
3. Reinstall the older CLI and its matching skills. If the older release distributed the CLI and skills separately, use matching versions. Carry back any changes you made after migration that you still need. Team and repository maintainers can revert their file renames where the older release requires them.

## Remove AWB {#uninstall}

Run this command only if you enabled the optional Linux temperature logger. It keeps existing temperature logs.

```sh
awb ops thermal uninstall
```

If you applied managed setup, run `awb uninstall` with the default Codex home (`~/.codex`) while the current launcher and its matching skills are still installed. If `CODEX_HOME` points elsewhere, keep that setting and stop with the skills and launcher still installed.

```sh
awb uninstall
```

Continue only after managed uninstall succeeds, or if you installed only skills and never applied managed setup. If you applied managed setup and uninstall is skipped, reports a no-op, or fails, stop and keep the skills and launcher. Managed uninstall removes the unmodified files it owns. If you also want to remove public skills installed separately with the Skills CLI, remove only those you installed. Use this command if you installed all five.

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

If you installed `@onsager/awb` globally, use the command below. If a Linux upgrade replaced it with a platform package, use the installed platform package name and its npm prefix.

```sh
npm uninstall -g @onsager/awb
```

Uninstall retains current personal instructions. On Windows, an edited managed Codex instructions copy is kept intact. If it still contains AWB markers and you plan to reinstall, move your edits into `~/.agents/AGENTS.md` and move the retained copy aside before installing again.
