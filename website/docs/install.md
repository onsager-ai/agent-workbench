---
title: Install and verify
description: Install Agent Workbench, verify hook status, and roll back the managed setup.
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import {AgentPrompt, Step, Steps} from '@site/src/components/DocsBlocks';

Set up Agent Workbench in Claude Code or Codex. Follow this guide in your browser, paste it into chat, or give an agent the Markdown URL.

## Agent install prompt {#agent-prompt}

<AgentPrompt title="Agent prompt" copyLabel="Copy prompt">

Check Node.js 22.20+, Git, and that Claude Code or Codex CLI is installed and signed in. Codex hooks need 0.141+. On Windows, Codex uses Windows PowerShell and Claude requires exec-form hooks.

Before running any AWB setup, status, trust, or rollback command, check whether CODEX_HOME points outside the default Codex home (~/.codex). If it does, stop and tell me. Keep CODEX_HOME as configured. In a Codex session using that custom home, /hooks can only show hooks already registered there for review.

Before setup, tell me what changes in my home directory and which tools get hooks. Wait for my approval, then run:

```sh
npx --yes @onsager/awb@latest setup
```

Use awb --version and awb status --verbose to check the effective runtime, setup, and hooks. If I use Codex, ask me to approve the hooks separately after setup registers them. With the default Codex home, I can run awb trust myself or review and approve the hooks in /hooks. Never auto-approve or bypass trust. Open a new session after hook trust is recorded.

If I request rollback, follow the guide’s rollback steps in order. Remove only the five named public AWB skills.

</AgentPrompt>

## Prerequisites {#prerequisites}

- Linux, macOS, or Windows with **Node.js 22.20+**, **Git**, and installed and signed-in **Claude Code** or **Codex CLI**.
- Codex hooks require **Codex CLI 0.141+**.
- On Windows, Codex hooks use Windows PowerShell. Claude Code needs exec-form hook support.

## Install {#install}

:::note[Before running setup]
Managed setup requires the default Codex home (`~/.codex`) for `awb setup`, `awb install`, `awb status`, `awb trust`, and `awb uninstall`. If `CODEX_HOME` points elsewhere, skip those commands and keep your current setting. In a Codex session using the custom home, you can use `/hooks` to review only hooks already registered there.

Setup downloads skills, adds shared work rules in your home directory, and registers hooks for installed tools. Your existing instructions stay in place. [Approve Codex hooks separately after setup](#verify).
:::

<Tabs>
<TabItem value="npx" label="One-shot (npx)">

```sh
npx --yes @onsager/awb@latest setup
```

</TabItem>
<TabItem value="skills" label="Skills only">

```sh
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill '*' -y
```

This copies the skills. With the default Codex home, run `awb install` later if you already have the launcher and want to apply shared instructions and hooks.

</TabItem>
</Tabs>

On a fresh home, setup distributes the public skills from the GitHub repository's default ref. On an existing installation, it updates through the native Skills lock and reapplies setup. Follow the PATH hint if shown. Use `agent-workbench` if another tool owns `awb`. An optional `npm install -g @onsager/awb@latest` adds the package's launcher to the current npm prefix.

## User configuration {#user-config}

You can use the shipped defaults on a fresh install. For overrides, use [`~/.awb/config.yml`](./workers-config.md#files). If you're upgrading an existing installation, see [which configuration files AWB migrates](./upgrade-rollback.md#config-migration).

## Verify and review hook trust {#verify}

Run the status commands only with the default Codex home.

```sh
awb --version
awb status --verbose
awb status --json
```

`awb --version` prints the effective CLI release. Status lists the launcher used, npm packages found on PATH, the loaded runtime, and the last applied setup. Look for the Setup row and the registrations marked `applied`. Check `hook_runtime` for the installed hook files and `codex_trust` for approval after you trust the hooks. Open a new session to pick up changes. [Read setup status](./troubleshooting.md#status)

:::caution[Codex hook approval stays with you]
For the default Codex home, run `awb trust` yourself or review and approve the hooks in `/hooks`. Running `awb trust` is the approval, including when stdin, stdout, and stderr are redirected.
:::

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
<Step number={3} title="Remove the five AWB skills">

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
