---
title: Install and verify
description: Install Agent Workbench, verify hook status, and roll back the managed setup.
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import {AgentPrompt, Step, Steps} from '@site/src/components/DocsBlocks';

For a fresh install, install the CLI with npm, then run `awb setup` to configure Claude Code or Codex. [Go straight to the terminal instructions](#install) or copy the prompt below into your agent. For an existing installation, follow the [upgrade guide](./upgrade-rollback.md#upgrade).

## Agent install prompt {#agent-prompt}

<AgentPrompt title="Agent prompt" copyLabel="Copy prompt">

Check Node.js 22.20+, Git, and that Claude Code or Codex CLI is installed and signed in. Codex hooks need 0.141+. On Windows, Codex uses Windows PowerShell and Claude requires exec-form hooks.

Check CODEX_HOME. If it points outside the default Codex home (~/.codex), stop, tell me, and leave the setting unchanged.

Confirm this is a fresh installation. If AWB is already installed, use the upgrade guide.

Explain which files in my home directory will change, which tools will get hooks, and which Codex hooks AWB will trust automatically. Wait for my approval, then run these commands in order. If policy reserves a command for the operator, show me how to run it in my terminal.

```sh
npm install -g @onsager/awb
awb setup
```

Check the active version, setup, and hooks with awb --version and awb status --verbose. If any AWB Codex hooks remain untrusted, report the issue and leave existing trust records intact. Remind me to start a new session.

If I request rollback, follow the guide’s rollback steps in order. If removing separately installed skills, limit removal to the named AWB skills.

</AgentPrompt>

## Prerequisites {#prerequisites}

- Linux, macOS, or Windows with **Node.js 22.20+**, **Git**, and installed and signed-in **Claude Code** or **Codex CLI**.
- Codex hooks require **Codex CLI 0.141+**.
- On Windows, Codex hooks use Windows PowerShell. Claude Code needs exec-form hook support.

## Install {#install}

:::note[Before running setup]
Use the default Codex home (`~/.codex`) for `awb setup`, `awb install`, `awb update`, `awb status`, `awb trust`, and `awb uninstall`. If `CODEX_HOME` points elsewhere, keep that setting and skip those commands. In that custom home, Codex’s `/hooks` shows only hooks already registered there.
:::

<Tabs>
<TabItem value="npm" label="Global install (npm)">

```sh
npm install -g @onsager/awb
awb setup
```

One npm install provides both `awb` and `agent-workbench`. If your shell selects another tool for `awb`, use `agent-workbench` and resolve any PATH conflicts reported by setup. Run just the first line if you only need the CLI.

</TabItem>
<TabItem value="npx" label="One-shot (npx)">

```sh
npx --yes @onsager/awb@latest setup
```

Use this instead of the global npm install. AWB creates local launchers when needed. Follow any PATH instructions it prints.

</TabItem>
<TabItem value="skills" label="Skills only">

```sh
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill '*' -y
```

Choose this option if you only want skill files. For the AWB commands, shared instructions, and managed hooks, use either of the first two options. Setup includes the matching public skills.

</TabItem>
</Tabs>

`@onsager/awb` uses a small JavaScript launcher to select the bundled Rust executable with its matching embedded public skills. `awb setup` installs those skills, adds shared instructions alongside your own, and registers hooks for installed tools. It automatically trusts AWB-managed Codex hooks and reuses the global npm launchers when present. For an existing installation, see the [upgrade guide](./upgrade-rollback.md#upgrade).

## User configuration {#user-config}

You can use the shipped defaults on a fresh install. For overrides, use [`~/.awb/config.yml`](./workers-config.md#files). If you're upgrading an existing installation, see [which configuration files AWB migrates](./upgrade-rollback.md#config-migration).

## Verify and review hook trust {#verify}

Run the status commands only with the default Codex home.

```sh
awb --version
awb status --verbose
awb status --json
```

Confirm `Setup: applied` (`setup_state: "applied"` in JSON). If AWB registered Codex hooks, each `Codex <label>` row should show `trusted`. In JSON, check the entries in `codex_trust`. Start a new session to pick up the changes.

You can usually skip `awb trust`. If status reports `Action needed`, [check the hook registrations and trust records](./troubleshooting.md#codex-trust) first.

## Rollback and uninstall {#rollback}

<Steps>
<Step number={1} title="Remove the optional Linux logger">

Run this only if you enabled the logger. Temperature logs are retained.

```sh
awb ops thermal uninstall
```

</Step>
<Step number={2} title="Roll back managed setup">

If you applied managed setup, run `awb uninstall` with the default Codex home (`~/.codex`) while the current launcher and its matching skills are still installed. If `CODEX_HOME` points elsewhere, keep that setting and stop with the skills and launcher still installed. Uninstall preserves your personal instructions, edits, user config and decision key.

```sh
awb uninstall
```

Continue only after managed uninstall succeeds, or if you installed only skills and never applied managed setup. If you applied managed setup and uninstall is skipped, reports a no-op, or fails, stop and keep the skills and launcher.

</Step>
<Step number={3} title="Remove separately installed skills">

Managed uninstall removes the unmodified files it owns. If you also want to remove public skills installed separately with the Skills CLI, remove only the AWB skills you installed. Use this command if you installed all five.

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

</Step>
<Step number={4} title="Remove the global npm package">

Run this if you installed the npm package globally.

```sh
npm uninstall -g @onsager/awb
```

</Step>
</Steps>
