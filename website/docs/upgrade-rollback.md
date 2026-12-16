---
title: Upgrade, roll back, or uninstall
description: Update the launcher and skills, restore a Worker override, or remove managed setup and package files.
---

Update AWB's skills and managed setup, or remove the installation while keeping your personal instructions.

## Review and apply a pinned operator upgrade {#operator-upgrade}

On Linux, an operator can upgrade the npm package, both managed launchers, the public Skills and optional personal skill, the generated Workers, and the harness settings in one reviewed operation. Close active harness sessions and pause other setup or Skills commands for this home before starting. Run the command from a separate interactive terminal.

Get the upgrade-capable target archive and its independently verified SHA-256. Its runtime files must match the pinned public Skills commit. Keep the original archive for the npm package currently installed in the selected prefix, even if it reports the same version as the target. For example, the published v0.3.5 package predates `upgrade`.

Verify the target archive before installing it in a separate prefix. Use that prefix's executable for the upgrade and any recovery.

```sh
target=/path/to/target.tgz
target_sha256=ARCHIVE_SHA256
bootstrap="$(mktemp -d)"
printf '%s  %s\n' "$target_sha256" "$target" | sha256sum --check &&
  npm install --global --prefix "$bootstrap" --ignore-scripts "$target" &&
  "$bootstrap/bin/awb" upgrade \
  --npm-prefix "$HOME/.npm-global" \
  --package "$target" --sha256 "$target_sha256" \
  --public PUBLIC_COMMIT --personal PERSONAL_COMMIT \
  --previous-package "/path/to/previous.tgz"
```

Omit `--previous-package` when the destination prefix is empty or contains the exact target. A configured personal skill uses the GitHub repository already recorded in the Native Skills lock and needs its own full commit pin. Omit `--personal` when no personal skill is configured.

If the installed Native Skills lock records only a folder hash or floating ref, add `--previous-public COMMIT` or `--previous-personal COMMIT` for the affected source. Use the full SHA of the commit originally installed, from a trusted rollout record or checkout. AWB checks the installed files against that commit before replacement. Private Skills staging uses your existing Git credentials. If authentication fails, verify repository access and configure your Git credential helper before retrying.

Choose a destination prefix under your home on the same filesystem as AWB's state. The prefix's npm launchers and AWB's managed launchers must have distinct paths. The command requires the default Codex and Claude settings locations and Linux `flock`.

AWB prepares the upgrade before showing the archive digest, commit pins, affected files, and any new Codex approvals. The prompt's digest covers the prepared files and their previous identities. Type the displayed `apply` command once after reviewing the plan. Edits made during planning or review invalidate the plan. Existing matching approvals and unrelated settings are preserved. An ownership conflict within a managed tree stops the upgrade and identifies the file to reconcile.

If the process stops after activation starts, run `"$bootstrap/bin/awb" upgrade --recover` from the same separate installation. AWB checks the pending record under the setup lock and restores previous files, permissions, and links. If an entry changed independently, AWB keeps the edit and reports the path to reconcile. The private recovery record and backups are under `~/.local/state/agent-workbench/upgrade/` until recovery verifies the previous installation. Keep the archive and this directory available while resolving recovery.

AWB publishes individual filesystem entries atomically. Keep harness sessions closed until the upgrade or recovery finishes, then reopen them to load the verified settings. The operator upgrade covers global setup. Existing Antigravity workspace registrations use their usual workspace setup command.

## Update the launcher and skills {#upgrade}

:::note[Before updating or rolling back]
Managed setup requires the default Codex home (`~/.codex`) for the `setup`, `install`, `update`, `status`, `trust`, and `uninstall` commands on this page. If `CODEX_HOME` points elsewhere, keep your current setting and stop before updating or rolling back managed setup. In a Codex session using the custom home, you can use `/hooks` to review only hooks already registered there.
:::

Use the same setup command for a fresh install or an upgrade. The explicit npm package spec lets you start even when a stale `awb` or `agent-workbench` appears first on PATH.

```sh
npx --yes @onsager/awb@latest setup
npx --yes @onsager/awb@latest status --verbose
```

For a working installation, `awb update` uses the native Skills lock and reapplies the refreshed setup. If you keep global npm launchers, update the package separately. `npm prefix -g` shows the current prefix. Replace `/path/to/npm-prefix` with the prefix whose launchers you want to update.

```sh
npm install -g --prefix "/path/to/npm-prefix" @onsager/awb@latest
```

Older npm launchers such as v0.3.2 report the package version for `--version` and delegate `status` to the installed skills. An older package in another prefix can still come first on PATH after the upgrade. In `status --verbose`, check the first candidate for `awb` and `agent-workbench`. Use `command -v awb` and `command -v agent-workbench` on POSIX or `Get-Command awb, agent-workbench -All` in PowerShell to check which paths your shell selects. If you keep the older package, put the managed bin directory or the updated prefix first. If npm reports a conflict with a managed launcher in the same directory, use the one-shot setup command or choose another npm prefix.

If you already refreshed the skills yourself or changed a local Worker override, run `awb install` to apply the files on disk. If any Codex hooks need approval after setup or update, approve them separately. For the default Codex home, run `awb trust` yourself or review and approve the hooks in `/hooks`. Then open a new session. [Check hook trust status](./troubleshooting.md#codex-trust).

## Apply pinned public and personal skills {#pinned-skills}

For a rollout pinned to exact commits, stage the public skills and any configured personal skill separately. Replace `PUBLIC_COMMIT` and `PERSONAL_COMMIT` with the full 40-character commit SHAs. Replace `ORG/REPO` and `example-workbench` with your private repository and configured skill name. Use your existing GitHub access for the private repository and skip that command if you use only public skills. If you keep global npm launchers, use the prefix command above with the intended package version.

```sh
npx --yes skills@1.10.1 add 'https://github.com/onsager-ai/agent-workbench#PUBLIC_COMMIT' -g -a codex -a claude-code --skill '*' -y
npx --yes skills@1.10.1 add 'https://github.com/ORG/REPO#PERSONAL_COMMIT' -g -a codex -a claude-code --skill example-workbench -y
node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" install
node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" status --verbose
```

The two `node` commands also work in PowerShell. Run `install` after staging succeeds. It applies the staged files without refreshing skills and updates the managed launchers. The direct `status` command shows the installed and applied versions and the commands on PATH, even when an older npm launcher comes first. `setup` and `update` refresh skills through the native lock on an existing setup. A fresh npm bootstrap uses the public repository's default ref. The npm package version sets the minimum runtime release for npm `setup`. If a refresh cannot reach that release, npm `setup` reports the mismatch before applying managed setup.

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

Team maintainers rename `workers.yml` to `config.yml` and `workers.d/` to `config.d/`, and change any supplied `version: 2` to `version: 3`. Setup reads the old team layout with a warning for one release. If both layouts contain config files, setup compares their merged settings, uses the new layout when they match, and reports a conflict when they differ. Keep the files and their fragments together in one layout. Repository maintainers follow the [repository transition steps](./repository-config.md#runtime).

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
