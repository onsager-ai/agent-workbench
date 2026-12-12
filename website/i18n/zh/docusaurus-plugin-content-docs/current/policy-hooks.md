---
title: 策略钩子规则
description: 查看哪些操作受到限制、哪些委派需要批准，以及各编码客户端的钩子覆盖范围。
---

用本页查询哪些操作会被 AWB 检查，以及何时需要用户批准。编码客户端将匹配的事件发给已安装的钩子后，才会触发检查。

## 工具检查与批准 {#tool-checks}

| 检查项 | 行为 |
| --- | --- |
| 受保护分支 | 拦截可识别的 shell 命令，禁止检出本地 `main` 或 `master`、在其上提交，或推送这些分支。请用任务分支工作。 |
| GitHub 轮询 | 拦截可识别的轮询形式，例如 GitHub CLI 的监听命令、含 `sleep` 的 `while` 或 `until` 循环，以及同时含 `sleep` 和 `gh` 的 `for` 循环。 |
| Worker 模型和隔离 | 核对当前 [Worker 档位](./workers-config.md#default-tiers)、所选模型和隔离方式。T3 服务商档位使用配置中指定的服务商实例和完整模型 ID。只读 Worker 的文件编辑和可识别的 shell 写操作会被拦截。 |
| 委派审批 | L3 及其他要求审批的档位需逐任务批准。被拒绝后，先取得批准，然后在任务说明中单独加一行 `L3 approval: <link to the approval>`。 |
| Manager 工作限制 | 未取得直接工作批准的 Claude Manager 或已登记的 Codex Manager，每轮最多进行五次计入额度的调用。钩子也会拦截未经批准的直接编辑和可识别的写操作。请将实施工作委派给 Worker。 |
| T3 会话查询 | 列表和读取受 `policy.thread_limits` 限制。列出会话时需提供 `settled: false` 或非空 `statuses`，大范围查询需要 `titleContains` 或 `statuses`，包含子代理时需要 `projectId`。读取会话需提供 `limit`。 |
| 回复末尾提问 | 如果回复以应通过客户端提问界面提出的问题结尾，Stop 钩子可退回该回复，要求改用提问工具。 |

钩子识别受支持的工具和常见 shell 写法。沙箱隔离请用客户端的原生权限配置。[排查钩子拒绝](./troubleshooting.md#denials)

## 客户端与平台覆盖范围 {#coverage}

- **Claude Code** 会安装广泛匹配的 `PreToolUse` 钩子、`Stop` 钩子，以及部分调用后的检查。Claude 可以为受支持的钩子请求弹出原生审批提示。对于需要审批的 Worker 委派，AWB 检查任务说明里的批准引用。具名 Worker 使用生成的模型配置，AWB 会拒绝为它另行覆盖模型。
- **Codex CLI** 需要支持钩子的版本，并且[钩子已获得信任](./troubleshooting.md#codex-trust)。其 `PreToolUse` 钩子匹配指定工具，包括 shell、`apply_patch`、`spawn_agent` 及部分 T3 调用。如果钩子请求 `ask`，Codex 适配器会返回拒绝并提示取得用户批准后重试。Manager 专属限制只适用于已登记的 Codex 会话。
- **Antigravity CLI** 需要在工作区主动启用钩子。用 `awb install --antigravity --workspace PATH` 安装后，在 Antigravity 中选中钩子。适配器检查其覆盖的 shell 和 T3 调用，并拦截绕开 Worker 档位规则的原生子代理或工作流工具。
- **Windows** 上的 Claude Code 以 exec 形式直接运行 Node 钩子，Codex 通过 Windows PowerShell 运行钩子。未获批准的 Manager 和只读 Worker 只能使用一组有限的简单 shell 读取命令。遇到复合命令或无法识别的命令，请用原生读取工具。私有文件的权限由 Windows 用户目录的访问控制管理。

如需试算仓库策略并查看规则来源，参见[规则试算](./repository-config.md#dry-run)。
