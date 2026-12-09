---
title: 首次委派任务
description: 委派一个小改动，然后检查 Worker 的 diff 和验证结果。
---

import {AgentPrompt, EndpointBar, Step, Steps} from '@site/src/components/DocsBlocks';

先选一个一眼就能看完 diff 的小改动。在你有权修改的仓库里新开 Claude Code 或 Codex 会话，并确保工具自带的子 Agent 功能可用。

<EndpointBar />

## 首次委派提示词 {#prompt}

<AgentPrompt title="任务提示词" copyLabel="复制提示词">

把一个小修复委派给 Worker。请它在新的任务分支上修正这个仓库 README 里的一个错别字。检查 diff 后告诉我改了什么。

</AgentPrompt>

## Manager 和 Worker 怎么配合 {#workflow}

<Steps>
<Step number={1} title="把任务范围交代清楚">

Manager 说明仓库、分支、目标文件、允许的改动、需要跑的检查，以及要交回的验证结果。

</Step>
<Step number={2} title="完成并检查改动">

Worker 按要求修改和检查，汇报 diff、检查结果和局限。Worker 自己完成分配到的任务，不再启动下一层 Agent。

</Step>
<Step number={3} title="检查交回的结果">

Manager 核对分支和 diff，确认改动没有超出范围，再说明改了什么、怎么验证的。

</Step>
</Steps>

## 选择 Worker 档位 {#tiers}

| 档位 | 适用任务 |
| --- | --- |
| L1 | 范围明确、容易验收的小改动，比如修正 README 里的错别字。 |
| L2 | 调研、技术验证和架构工作。 |
| L3 | 能力最强，每次使用都需要用户明确批准。 |

## 验收清单 {#review}

- 核对仓库和任务分支。
- 检查 diff 是否完成了要求的改动，有没有夹带无关修改。
- 确认跑了哪些检查、结果如何，以及还有哪些地方没验证。
