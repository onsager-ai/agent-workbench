---
title: Upgrade, roll back, or uninstall
description: Update the launcher and skills, restore a Worker override, or remove managed setup and package files.
---

Update AWB's skills and managed setup, or remove the installation while keeping your personal instructions.

## Update the launcher and skills {#upgrade}

If you installed the launcher globally with npm, update the package first. Then use `awb update` to refresh AWB's installed skills through the native Skills CLI and reapply setup.

```sh
npm install -g @onsager/awb@0.3.2
awb update
awb --version
awb status
```

With an npx setup, you can run `npx @onsager/awb@0.3.2 setup` again to fetch AWB's public skills and apply setup. The npm pin selects the launcher version. Setup fetches the public skills from the repository's default ref, while `awb update` uses the installed Skills lock's sources and refs.

If you already refreshed the skills yourself or changed a local Worker override, run `awb install` to apply the files on disk. Reopen your coding session and [review Codex hook trust](./troubleshooting.md#codex-trust) if needed.

## Recover an earlier configuration {#recover}

For a bad Worker configuration change, restore your previous local `workers.yml` and run `awb install`. For a failed skill update, read the error and run `awb status --json` before retrying. Use [the reported status and paths](./troubleshooting.md#status) to find a missing file, invalid setting, or conflict.

`awb uninstall` rolls back AWB-managed setup and retains private edits and backups. Backups are historical snapshots. Recover individual settings from them after reviewing their contents. Installing an older npm launcher changes the launcher only. Skill revisions and managed configuration have their own update and apply steps.

## Remove AWB {#uninstall}

Run the first command only if you enabled the optional Linux temperature logger. It keeps existing temperature logs. The next command removes managed setup while the installed skills are still available. The last two commands remove the five public AWB skills and, if installed globally, the npm package.

```sh
awb ops thermal uninstall
awb uninstall
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
npm uninstall -g @onsager/awb
```

Uninstall retains current personal instructions. On Windows, an edited managed Codex instructions copy is kept intact. If it still contains AWB markers and you plan to reinstall, move your edits into `~/.agents/AGENTS.md` and move the retained copy aside before installing again.
