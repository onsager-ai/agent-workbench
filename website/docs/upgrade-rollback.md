---
title: Upgrade, roll back, or uninstall
description: Update the launcher and skills, restore a Worker override, or remove managed setup and package files.
---

Update AWB's skills and managed setup, or remove the installation while keeping your personal instructions.

## Update the launcher and skills {#upgrade}

:::note[Before updating or rolling back]
Managed setup requires the default Codex home (`~/.codex`) for the `setup`, `install`, `update`, `status`, `trust`, and `uninstall` commands on this page. If `CODEX_HOME` points elsewhere, keep your current setting and stop before updating or rolling back managed setup. In a Codex session using the custom home, you can use `/hooks` to review only hooks already registered there.
:::

If you installed AWB globally with npm, run these commands in your terminal.

```sh
npm install -g @onsager/awb@latest
awb update
awb status --verbose
```

The first command updates the CLI. `awb update` refreshes the skills using the native Skills lock and reapplies setup. Skip the first command if you only want to refresh skills and settings. If you already refreshed the skills yourself or only edited local settings, run `awb install` instead.

AWB automatically trusts the Codex hooks it manages when it applies setup. [Check the trust records](./troubleshooting.md#codex-trust) if any still need attention. Open a new session to pick up the changes.

### Check for older launchers

If you originally used npx or an old launcher comes first on PATH, you can select the latest npm package directly.

```sh
npx --yes @onsager/awb@latest setup
npx --yes @onsager/awb@latest status --verbose
```

If you use multiple npm prefixes, `npm prefix -g` shows the current one. To update the launchers in a different prefix, replace the path below with that prefix.

```sh
npm install -g --prefix "/path/to/npm-prefix" @onsager/awb@latest
```

Older npm launchers such as v0.3.2 report the package version for `--version` and delegate `status` to the installed skills. An older package in another prefix can still come first on PATH after the upgrade. In `status --verbose`, check the first candidate for `awb` and `agent-workbench`. Use `command -v awb` and `command -v agent-workbench` on POSIX or `Get-Command awb, agent-workbench -All` in PowerShell to check which paths your shell selects. If you keep the older package, put the managed bin directory or the updated prefix first. If npm reports a conflict with a managed launcher in the same directory, use the one-shot setup command or choose another npm prefix.

On Windows, a legacy `.cmd` launcher can stay in place while it is running. Run `awb setup` or `awb update` from the updated npm prefix to remove the old managed launchers.

## Apply pinned public and personal skills {#pinned-skills}

For a rollout pinned to exact commits, stage the public skills and any configured personal skill separately. Replace `PUBLIC_COMMIT` and `PERSONAL_COMMIT` with the full 40-character commit SHAs. Replace `ORG/REPO` and `example-workbench` with your private repository and configured skill name. Use your existing GitHub access for the private repository and skip that command if you use only public skills. If you keep global npm launchers, use the prefix command above with the intended package version.

```sh
npx --yes skills@1.10.1 add 'https://github.com/onsager-ai/agent-workbench#PUBLIC_COMMIT' -g -a codex -a claude-code --skill '*' -y
npx --yes skills@1.10.1 add 'https://github.com/ORG/REPO#PERSONAL_COMMIT' -g -a codex -a claude-code --skill example-workbench -y
node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" install
node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" status --verbose
```

The two `node` commands also work in PowerShell. Run `install` after staging succeeds. It applies the staged files without refreshing skills and updates the managed launchers. The direct `status` command shows the installed and applied versions and the commands on PATH, even when an older npm launcher comes first. `setup` and `update` refresh skills through the native lock on an existing setup. A fresh npm bootstrap uses the public repository's default ref. The npm package version sets the minimum runtime release for npm `setup`. If a refresh cannot reach that release, npm `setup` reports the mismatch before applying managed setup.

## Upgrade an existing Linux installation with review and recovery {#operator-upgrade}

Use a verified target npm archive that includes `awb upgrade`, the full commit for its matching public skills, and the full commit for any configured personal skill. Run from a separate operator terminal using the installed account. Close agent sessions and pause other setup or configuration changes until the upgrade or recovery completes. The active npm prefix and managed files must be user-owned, within the selected home, and on the journal's filesystem. Use a distinct npm prefix from `~/.local` and keep third-party launchers out of the selected PATH.

Install the verified archive into a temporary bootstrap prefix outside the active paths. Keep that prefix until the result is confirmed so recovery can start even if an active launcher was interrupted. Set `TARGET_ARCHIVE`, `TARGET_SHA256`, `ACTIVE_PREFIX`, and `PUBLIC_COMMIT` to the verified archive, its independently obtained checksum, the active npm prefix, and the target public commit.

```sh
bootstrap=$(mktemp -d)
printf '%s  %s\n' "$TARGET_SHA256" "$TARGET_ARCHIVE" | sha256sum --check
# Continue once the checksum matches.
npm install -g --prefix "$bootstrap" --ignore-scripts "$TARGET_ARCHIVE"
"$bootstrap/bin/awb" upgrade --npm-prefix "$ACTIVE_PREFIX" \
  --package "$TARGET_ARCHIVE" --sha256 "$TARGET_SHA256" --public "$PUBLIC_COMMIT"
```

Pass `--previous-package` with the original archive if the active npm package differs from the target. For example, use the published v0.3.5 archive when upgrading that version. Pass `--personal` with the configured personal skill's target commit. When the installed Skills lock lacks an immutable commit, supply `--previous-public` or `--previous-personal` with the corresponding installed revision. Private skills use your existing Git access.

Put `--plan` immediately after `upgrade` to stage the same inputs and see the proposed changes in the operator terminal. Preflight uses temporary staging files and the upgrade locks. If an interrupted upgrade needs recovery, preflight stops and leaves the journal and backups in place. The printed plan digest describes that run. Applying the upgrade requires approval of the fresh plan shown by `awb upgrade`.

Review the pinned inputs, proposed file changes, and any Codex approvals before typing the displayed `apply` command. The plan reuses verified approvals for unchanged Codex registrations. Drift invalidates the plan. Repeating an already applied plan reports a no-op. Use `awb status --verbose` to check the applied runtime, launchers, and hooks before starting new sessions.

After an interruption, run `"$bootstrap/bin/awb" upgrade --recover` from the operator terminal. The next upgrade also recovers first. If recovery finds an edited file, it leaves the edit and the private backups in place and reports the conflict. Keep a copy of the edit, reconcile the reported entry against the recorded versions, and rerun recovery before attempting another upgrade.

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
4. As the operator, run `awb install` in your terminal to refresh the recorded paths. Check that `awb status --verbose` shows `applied` for `Resolved Worker configuration`. Old paths can leave this row marked `outdated` even when the settings match.

For repository configuration, follow the [repository transition steps](./repository-config.md#runtime).

## Recover an earlier configuration {#recover}

Use the following AWB commands only with the default Codex home.

For a bad Worker configuration change, restore the previous Worker settings in your user `config.yml` and run `awb install`. For a failed skill update, run `npx --yes @onsager/awb@latest status --json` before retrying. Restore the matching canonical skill files or native Skills lock from a known copy if the runtime or its ownership is incomplete. For an edited launcher, keep a copy and move the edit aside after reviewing it. Then reapply the available assets with `node ~/.agents/skills/workbench-setup/scripts/workbench.mjs install` on POSIX or `node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" install` in PowerShell. Run the setup command again once the applied setup and native lock are sound. [Read the reported status and paths](./troubleshooting.md#status).

`awb uninstall` rolls back AWB-managed setup and retains private edits and backups. Backups are historical snapshots. Recover individual settings from them after reviewing their contents.

## Downgrade to the legacy configuration format {#downgrade}

1. If you applied managed setup, run `awb uninstall` with the current launcher and its matching skills still installed, using the default Codex home (`~/.codex`). If `CODEX_HOME` points elsewhere, keep that setting and stop with the skills and launcher still installed.

   Continue only after managed uninstall succeeds, or if you installed only skills and never applied managed setup. If you applied managed setup and uninstall is skipped, reports a no-op, or fails, stop and keep the skills and launcher. Keep `config.yml`, `decide.key` (or your configured key file), and the migration record.
2. Restore any legacy files you moved. Use the default or absolute XDG legacy location listed [above](#config-migration) for `workers.yml` and the selected home's `~/.config/agent-workbench` for `operator.json` and `decide.json`. On POSIX set `decide.json` to mode `0600`. On Windows, give only the owning account access, using the [Windows key steps](./decide-config.md#config) for that file.
3. Reinstall the older CLI and its matching skills. An npm version pin selects the launcher, so use the matching release or revision when installing the skills. Carry back any changes you made after migration that you still need. Team and repository maintainers can revert their file renames where the older release requires them.

## Remove AWB {#uninstall}

Run this command only if you enabled the optional Linux temperature logger. It keeps existing temperature logs.

```sh
awb ops thermal uninstall
```

If you applied managed setup, run `awb uninstall` with the default Codex home (`~/.codex`) while the current launcher and its matching skills are still installed. If `CODEX_HOME` points elsewhere, keep that setting and stop with the skills and launcher still installed.

```sh
awb uninstall
```

Continue only after managed uninstall succeeds, or if you installed only skills and never applied managed setup. If you applied managed setup and uninstall is skipped, reports a no-op, or fails, stop and keep the skills and launcher. Then remove the five public AWB skills.

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

If you installed the npm package globally, remove it as well.

```sh
npm uninstall -g @onsager/awb
```

Uninstall retains current personal instructions. On Windows, an edited managed Codex instructions copy is kept intact. If it still contains AWB markers and you plan to reinstall, move your edits into `~/.agents/AGENTS.md` and move the retained copy aside before installing again.
