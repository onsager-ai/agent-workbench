---
title: 安装与验证
description: 安装 Agent Workbench，验证钩子状态，并按需回滚配置。
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import {AgentPrompt, Step, Steps} from '@site/src/components/DocsBlocks';

首次安装时，先用 npm 安装命令行工具，再运行 `awb setup` 配置 Claude Code 或 Codex。你可以[直接在终端安装](#install)，也可以把下面的提示词发给 Agent。已有安装请参阅[升级指南](./upgrade-rollback.md#upgrade)。

## Agent 安装提示词 {#agent-prompt}

<AgentPrompt title="安装提示词" copyLabel="复制提示词">

检查是否已安装 Node.js 22.20+、Git，以及 Claude Code 或 Codex CLI 是否已安装并登录。Codex 钩子要求 0.141+。在 Windows 上，Codex 使用 Windows PowerShell，Claude 需要支持 exec 形式的钩子。

检查 CODEX_HOME。如果它指向默认目录（~/.codex）以外的位置，请停下来告诉我，并保留当前设置。

先检查这是否为首次安装。如果已有 AWB 安装，请参阅升级指南。

先告诉我配置会改动主目录里的哪些文件、哪些工具会注册钩子，以及 AWB 会自动信任哪些 Codex 钩子。等我确认后，按顺序运行以下命令。如果策略要求由操作者执行，请把命令交给我在终端里运行。

```sh
npm install -g @onsager/awb
awb setup
```

用 awb --version 和 awb status --verbose 检查实际运行的版本、配置和钩子。如果 Codex 仍有未受信任的 AWB 钩子，请告诉我具体原因，保留已有的信任记录。提醒我新开会话加载更改。

如果我要求回滚，按指南中的顺序执行。如果还要移除单独安装的技能，只针对明确列出的 AWB 技能。

</AgentPrompt>

## 准备工作 {#prerequisites}

- Linux、macOS 或 Windows，已安装 **Node.js 22.20+** 和 **Git**，并已安装并登录 **Claude Code** 或 **Codex CLI**。
- Codex 钩子要求 **Codex CLI 0.141+**。
- 在 Windows 上，Codex 钩子使用 Windows PowerShell，Claude Code 需要支持 exec 形式的钩子。

## 安装 {#install}

:::note[运行安装前]
使用 `awb setup`、`awb install`、`awb update`、`awb status`、`awb trust` 和 `awb uninstall` 时，Codex 主目录必须是默认的 `~/.codex`。如果 `CODEX_HOME` 指向其他位置，请保留原设置并跳过这些命令。此时 Codex 的 `/hooks` 只能查看该目录中已注册的钩子。
:::

<Tabs>
<TabItem value="npm" label="全局安装（npm）">

```sh
npm install -g @onsager/awb
awb setup
```

npm 一次安装就提供 `awb` 和 `agent-workbench` 两个命令。如果终端把 `awb` 解析为其他工具，请使用 `agent-workbench`，并处理 setup 报出的 PATH 冲突。只需要命令行工具时，执行第一行即可。

</TabItem>
<TabItem value="npx" label="单次运行（npx）">

```sh
npx --yes @onsager/awb@latest setup
```

如果不想全局安装 npm 包，可以用这条命令完成配置。需要本地启动器时，AWB 会创建启动器并提示如何设置 PATH。

</TabItem>
<TabItem value="skills" label="仅安装技能">

```sh
npx skills add onsager-ai/agent-workbench -g -a codex -a claude-code --skill '*' -y
```

这条命令适用于只需要技能文件的用户。要使用 AWB 命令、共享指令和托管钩子，请选择前两个选项之一，setup 会安装配套公开技能。

</TabItem>
</Tabs>

`@onsager/awb` 通过小型 JavaScript 启动器选择随包提供的 Rust 可执行文件，其中内置了对应版本的公开技能。`awb setup` 安装这些技能，保留个人指令并添加共享指令，为已安装的工具注册钩子。它会自动信任 AWB 管理的 Codex 钩子，并复用全局 npm 启动器。已有安装请参阅[升级指南](./upgrade-rollback.md#upgrade)。

## 用户配置 {#user-config}

首次安装可以直接使用默认配置。如需修改，请编辑 [`~/.awb/config.yml`](./workers-config.md#files)。如果是从旧版升级，请查看[哪些配置会自动迁移](./upgrade-rollback.md#config-migration)。

## 验证安装与钩子信任 {#verify}

仅在使用默认 Codex 主目录时运行下面的状态检查命令。

```sh
awb --version
awb status --verbose
awb status --json
```

确认输出为 `Setup: applied`（JSON 中 `setup_state` 为 `"applied"`）。如果 AWB 注册了 Codex 钩子，请确认每条 `Codex <label>` 都显示 `trusted`，也可查看 JSON 中的 `codex_trust`。新开会话使配置生效。

通常无需再运行 `awb trust`。如果状态显示 `Action needed`，请先[检查钩子注册和信任记录](./troubleshooting.md#codex-trust)。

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
<Step number={3} title="移除单独安装的技能">

托管卸载会移除 AWB 管理且未被修改的文件。如果还要移除用 Skills CLI 单独安装的公开技能，请只移除你安装过的 AWB 技能。以下命令适用于五项都装过的情况。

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
