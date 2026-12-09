---
title: 概览
description: 了解 Agent Workbench 如何为编程 Agent 提供共享指令、技能与策略钩子。
---

import {EndpointBar} from '@site/src/components/DocsBlocks';

Agent Workbench（AWB）为 Claude Code 和 Codex 提供一套共享工作指令、可复用的技能和策略钩子。配置在用户级生效，换个仓库也能沿用同一套工作流程。

<EndpointBar />

## 安装后有哪些能力 {#what-you-get}

- **共享指令**规定与你对话的会话如何规划、委派和验收工作。
- **可移植技能**提供委派、请用户决策、工作交接、主机操作和安装的具体步骤。
- **策略钩子**在工具支持的操作上执行部分规则。使用 Codex 时，钩子须经你查看并信任后才会运行。
- **`awb` 命令行工具**用于在主目录里应用、验证、更新和移除由 AWB 管理的配置。

## 委派如何进行 {#delegation}

与你对话的是 **Manager（主会话）**。它负责记住目标和验收标准，把范围明确的任务交给 **Worker（子 Agent）**，再根据你的要求验收结果。Worker 接到具体任务后执行，向 Manager 汇报改动和验证结果。

完成[安装与验证](./install.md)后，试试[首次委派任务](./first-delegated-task.md)。

## 安装会改哪些文件 {#scope}

安装只在你的主目录里写入 AWB 管理的文件和配置，保留原有的个人指令、钩子和项目文件。撤销步骤见 [CLI 参考与回滚](./cli-reference.md)。
