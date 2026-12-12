---
title: Install and verify
description: Install Agent Workbench 0.3.2, verify hook status, and roll back the managed setup.
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import {AgentPrompt, Step, Steps} from '@site/src/components/DocsBlocks';

Set up Agent Workbench in Claude Code or Codex. Follow this guide in your browser, paste it into chat, or give an agent the Markdown URL.

## Agent install prompt {#agent-prompt}

<AgentPrompt title="Agent prompt" copyLabel="Copy prompt">

Check Node.js 22.20+, Git, and that Claude Code or Codex CLI is installed and signed in. Codex hooks need 0.141+. On Windows, Codex uses Windows PowerShell and Claude requires exec-form hooks.

Before setup, tell me what changes in my home directory and which tools get hooks. Wait for my approval, then run:

```sh
npx @onsager/awb@0.3.2 setup
```

Verify the npm launcher with npx @onsager/awb@0.3.2 --version. Use awb status --verbose to check setup and the relevant hooks. Ask me to review and approve Codex hooks with /hooks or explicitly run awb trust myself. Use /hooks with a custom Codex home. Never auto-approve or bypass trust. Open a new session.

If I request rollback, follow the guide’s rollback steps in order. Remove only the five named public AWB skills.

</AgentPrompt>

## Prerequisites {#prerequisites}

- Linux, macOS, or Windows with **Node.js 22.20+**, **Git**, and installed and signed-in **Claude Code** or **Codex CLI**.
- Codex hooks require **Codex CLI 0.141+**.
- On Windows, Codex hooks use Windows PowerShell. Claude Code needs exec-form hook support.

:::note[Before running setup]
Setup downloads skills, adds shared work rules in your home directory, and registers hooks for installed tools. Your existing instructions stay in place. If you use Codex, open `/hooks` yourself to review and approve the hooks.
:::

## Install v0.3.2 {#install}

<Tabs>
<TabItem value="npx" label="One-shot (npx)">

```sh
npx @onsager/awb@0.3.2 setup
```

</TabItem>
<TabItem value="npm" label="Global (npm)">

```sh
npm install -g @onsager/awb@0.3.2
awb setup
```

Follow any PATH hint. Use the `agent-workbench` alias if another command already uses `awb`.

</TabItem>
<TabItem value="skills" label="Skills only">

```sh
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill '*' -y
```

This copies the skills. Run `awb install` later if you already have the launcher and want to apply shared instructions and hooks.

</TabItem>
</Tabs>

`@0.3.2` pins the npm launcher. Both `setup` and skills-only installation fetch skills from the GitHub repository’s default ref.

## User configuration {#user-config}

You can use the shipped defaults on a fresh install. For overrides, use [`~/.awb/config.yml`](./workers-config.md#files). If you're upgrading an existing installation, see [which configuration files AWB migrates](./upgrade-rollback.md#config-migration).

## Verify and review hook trust {#verify}

```sh
awb --version
awb status --verbose
awb status --json
```

Check the launcher version and look for the Setup row and the relevant hooks marked `applied`. The global npm command reports its pinned version, and the launcher installed from skills can report the version of those skills. Codex should show `trusted` after human approval. Open a new session to pick up changes. [Read setup status](./troubleshooting.md#status)

:::caution[Codex hook approval stays with you]
Review and approve hooks yourself in Codex with `/hooks` or explicitly run `awb trust`. Use `/hooks` with a custom Codex home. Never bypass or auto-approve hook trust.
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

This preserves your personal instructions, edits, user config and decision key.

```sh
awb uninstall
```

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
