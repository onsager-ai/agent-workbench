---
title: 安装与验证
description: 安装 Agent Workbench 0.3.4，验证钩子状态，并按需回滚配置。
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import {AgentPrompt, Step, Steps} from '@site/src/components/DocsBlocks';

在 Claude Code 或 Codex 中配置 Agent Workbench。你可以在浏览器里按步骤操作，也可以复制指南到聊天窗口，或直接把 Markdown 地址交给 Agent。

## Agent 安装提示词 {#agent-prompt}

<AgentPrompt title="安装提示词" copyLabel="复制提示词">

检查是否已安装 Node.js 22.20+、Git，以及 Claude Code 或 Codex CLI 是否已安装并登录。Codex 钩子要求 0.141+。在 Windows 上，Codex 使用 Windows PowerShell，Claude 需要支持 exec 形式的钩子。

运行任何 AWB 安装、状态检查、信任或回滚命令前，先检查 CODEX_HOME 是否指向默认 Codex 主目录（~/.codex）以外的位置。如果是，先停下来告诉我，保留当前的 CODEX_HOME 设置。在使用自定义主目录的 Codex 会话中，/hooks 只能查看已在该目录注册的钩子。

先告诉我安装会改动主目录里的哪些内容，以及哪些工具会注册钩子。等我确认后运行：

```sh
npx @onsager/awb@0.3.4 setup
```

用 npx @onsager/awb@0.3.4 --version 确认 npm 启动器版本，再用 awb status --verbose 检查安装配置和相关钩子。如果我使用 Codex，安装时先注册钩子，再请我另行批准。使用默认 Codex 主目录时，我可以亲自执行 awb trust，也可以在 /hooks 中查看并批准钩子。不要绕过信任检查或自动批准。写入信任记录后，再新开会话。

如果我要求回滚，按指南中的顺序执行。只移除明确列出的五个 AWB 公开技能。

</AgentPrompt>

## 准备工作 {#prerequisites}

- Linux、macOS 或 Windows，已安装 **Node.js 22.20+** 和 **Git**，并已安装并登录 **Claude Code** 或 **Codex CLI**。
- Codex 钩子要求 **Codex CLI 0.141+**。
- 在 Windows 上，Codex 钩子使用 Windows PowerShell，Claude Code 需要支持 exec 形式的钩子。

## 安装 v0.3.4 {#install}

:::note[运行安装前]
AWB v0.3.4 的 `awb setup`、`awb install`、`awb status`、`awb trust` 和 `awb uninstall` 仅适用于默认 Codex 主目录（`~/.codex`）。如果 `CODEX_HOME` 指向其他位置，请跳过这些命令并保留当前设置。在使用自定义主目录的 Codex 会话中，`/hooks` 只能查看已在该目录注册的钩子。

安装会下载技能，在你的主目录里加上共享工作规则，并为已安装的工具注册钩子。你原有的指令会保留。安装完成后，请[另行批准 Codex 钩子](#verify)。
:::

<Tabs>
<TabItem value="npx" label="单次运行（npx）">

```sh
npx @onsager/awb@0.3.4 setup
```

</TabItem>
<TabItem value="npm" label="全局安装（npm）">

```sh
npm install -g @onsager/awb@0.3.4
awb setup
```

按提示配置 PATH。如果已有同名命令占用了 `awb`，请使用 `agent-workbench`。

</TabItem>
<TabItem value="skills" label="仅安装技能">

```sh
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill '*' -y
```

这个命令只复制技能。如果已经有启动器，且使用默认 Codex 主目录，之后可运行 `awb install` 来应用共享指令并注册钩子。

</TabItem>
</Tabs>

`@0.3.4` 固定的是 npm 启动器版本。`setup` 和仅安装技能都会从 GitHub 仓库的默认引用获取技能。

## 用户配置 {#user-config}

首次安装可以直接使用默认配置。如需修改，请编辑 [`~/.awb/config.yml`](./workers-config.md#files)。如果是从旧版升级，请查看[哪些配置会自动迁移](./upgrade-rollback.md#config-migration)。

## 验证安装与钩子信任 {#verify}

仅在使用默认 Codex 主目录时运行下面的状态检查命令。

```sh
awb --version
awb status --verbose
awb status --json
```

确认启动器版本，查看 Setup 一行和相关钩子的状态。钩子已应用时显示 `applied`。npm 全局安装的命令会显示固定的版本，从技能安装的启动器则可能显示技能版本。使用默认 Codex 主目录时，批准后检查 `codex_trust` 是否显示 `trusted`。请新开一个会话加载更改。[查看安装状态](./troubleshooting.md#status)

:::caution[请亲自批准 Codex 钩子]
使用默认 Codex 主目录时，可以亲自运行 `awb trust`，也可以在 `/hooks` 中查看并批准钩子。运行 `awb trust` 即表示同意，即使标准输入、标准输出和标准错误都被重定向也是如此。
:::

## 回滚与卸载 {#rollback}

<Steps>
<Step number={1} title="移除可选的 Linux 温度日志记录器">

仅在启用了记录器时执行。温度日志会保留。

```sh
awb ops thermal uninstall
```

</Step>
<Step number={2} title="回滚 AWB 管理的配置">

如果已应用托管配置，请在当前启动器及其配套技能仍在时，使用默认 Codex 主目录（`~/.codex`）运行 `awb uninstall`。如果 `CODEX_HOME` 指向其他位置，请保留当前设置、技能和启动器，并停止操作。卸载会保留个人指令、手动修改、用户配置和决策密钥。

```sh
awb uninstall
```

只有成功卸载托管配置，或只安装过技能且从未应用托管配置，才可继续。如果已应用托管配置，但跳过了卸载、命令提示未执行任何操作，或卸载失败，请停止并保留技能和启动器。

</Step>
<Step number={3} title="移除 AWB 的五个公开技能">

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

</Step>
<Step number={4} title="卸载全局 npm 包">

仅在全局安装过该 npm 包时执行。

```sh
npm uninstall -g @onsager/awb
```

</Step>
</Steps>
