---
title: Install and verify
description: Install Agent Workbench 0.3.1, verify hook status, and roll back the managed setup.
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import {AgentPrompt, EndpointBar, Step, Steps} from '@site/src/components/DocsBlocks';

Set up Agent Workbench in Claude Code or Codex. Follow this guide in your browser, paste it into chat, or give an agent the Markdown URL.

<EndpointBar />

## Agent install prompt {#agent-prompt}

<AgentPrompt title="Agent prompt" copyLabel="Copy prompt">

Check Node.js 22.20+, Git, and that Claude Code or Codex CLI is installed and signed in. Codex hooks need 0.141+. On Windows, Codex uses Windows PowerShell and Claude requires exec-form hooks.

Before setup, tell me what changes in my home directory and which tools get hooks. Wait for my approval, then run:

```sh
npx @onsager/awb@0.3.1 setup
```

Verify with awb --version and awb status. Expect 0.3.1, setup: applied, and the relevant hooks applied. Use awb status --json if needed. Ask me to review and approve Codex hooks with /hooks or explicitly run awb trust myself. Use /hooks with a custom Codex home. Never auto-approve or bypass trust. Open a new session.

If I request rollback, follow the guide’s rollback steps in order. Remove only the five named public AWB skills.

</AgentPrompt>

## Prerequisites {#prerequisites}

- Linux, macOS, or Windows with **Node.js 22.20+**, **Git**, and installed and signed-in **Claude Code** or **Codex CLI**.
- Codex hooks require **Codex CLI 0.141+**.
- On Windows, Codex hooks use Windows PowerShell. Claude Code needs exec-form hook support.

:::note[Before running setup]
Setup downloads skills, adds shared work rules in your home directory, and registers hooks for installed tools. Your existing instructions stay in place. If you use Codex, open `/hooks` yourself to review and approve the hooks.
:::

## Install v0.3.1 {#install}

<Tabs>
<TabItem value="npx" label="One-shot (npx)">

```sh
npx @onsager/awb@0.3.1 setup
```

</TabItem>
<TabItem value="npm" label="Global (npm)">

```sh
npm install -g @onsager/awb@0.3.1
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

`@0.3.1` pins the npm launcher. Both `setup` and skills-only installation fetch skills from the GitHub repository’s default ref.

## Verify and review hook trust {#verify}

```sh
awb --version
awb status
awb status --json
```

Expect `0.3.1` and `setup: applied`, with relevant hooks applied. Codex should show `trusted` after human approval. Open a new session to pick up changes.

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

This preserves your personal instructions and edits.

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
