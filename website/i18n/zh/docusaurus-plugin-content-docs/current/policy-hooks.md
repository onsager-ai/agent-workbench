---
title: 策略钩子规则
description: 查看受保护的操作、策略提醒、默认做法和各客户端的覆盖范围。
---

客户端将匹配的工具事件发给已安装的钩子后，AWB 才会检查。涉及受保护操作时，钩子可以拒绝调用。需要监控的操作会留下记录，有时也会提示。偏离推荐做法时，钩子记录这次选择，调用仍由客户端的原生权限处理。同一次调用可以先触发提醒，再被另一条保护规则拦截。

## 工具检查与批准 {#tool-checks}

| 检查项 | 行为 |
| --- | --- |
| Git 与可信配置 | 建议在任务分支工作。钩子拦截可识别的受保护分支推送、强制推送、可能丢失工作的重置，以及对已安装策略、钩子配置、授权状态或凭据的写入。Git 托管平台和客户端原生权限继续生效。 |
| 只读范围和委派审批 | 原生配置决定只读 Worker 可以访问的文件、工具和网络。钩子会检查覆盖范围内的写入、命令和隔离方式。L3 及配置为需要审批的档位仍需逐任务批准。在任务说明里单独写一行 `L3 approval: <link to the approval>`。 |
| 私有数据和会话连续性 | 密钥输入、环境绑定、私有浏览器配置、文件传输的凭据与目标路径，以及登记的一次性任务继续受保护。可能影响待回答问题的 Worker 消息需要排队。Antigravity 在受影响的后台工作运行时继续限制原生提问。 |
| 用量和工作量 | GitHub 等待命令可以触发提示。Claude 和已登记的 Codex Manager 每轮超过五次计数调用时提示，Antigravity Manager 超过八次时提示。通过实际使用数据评估模型、计划任务和工具的成本。 |
| 常规工作 | 编辑、shell 写入、模型、推理强度、T3 查询范围、消息路由与页脚格式遵循可调整的默认做法，由原生权限和工具校验决定能否执行。 |

钩子识别受支持的工具和常见 shell 命令。其他路径由原生沙箱、工具权限和仓库分支保护处理。[排查钩子拒绝](./troubleshooting.md#denials)

## 策略事件记录 {#event-records}

每条触发的规则各写一行 JSON，文件在状态目录的 `agent-workbench/denials/YYYY-MM-DD.jsonl`。日期使用 UTC。状态目录依次取 `AGENT_WORKBENCH_STATE_HOME`、`XDG_STATE_HOME` 或 `~/.local/state`。

| 字段 | 含义 |
| --- | --- |
| `time` | UTC 时间，ISO 8601 格式。 |
| `host` | 客户端标识，沿用旧字段。 |
| `machine` | 操作系统的主机名。 |
| `lane` | 根据工作区得出的工作线标识，无法识别时为 `null`。 |
| `rule` | 稳定的规则 ID。 |
| `group` 和 `outcome` | `hard/block` 表示拦截，`monitored/warn` 表示监控，`default/override` 表示偏离默认做法。 |

记录不包含提示词、命令文本、工具参数或消息正文。旧记录可能缺少新增字段。兼容标记使提示和默认偏离不计入 `awb status` 的拒绝统计。

## 客户端与平台覆盖范围 {#coverage}

- **Claude Code** 注册通用的 `PreToolUse` 钩子、回合初始化、Stop 页脚提示和部分调用后的检查。
- **Codex CLI** 需要[信任已安装的钩子](./troubleshooting.md#codex-trust)。覆盖指定的 shell、文件补丁、子代理和 T3 调用。
- **Antigravity CLI** 需要在工作区启用钩子。适配器通过 `overwrite` 返回参数修订。
- **Copilot CLI** 可启用受保护 Git 操作的检查。
- **Windows** 使用客户端支持的 PowerShell 路径。文件传输命令需要 POSIX 文件权限。

如需试算仓库策略，参见[规则试算](./repository-config.md#dry-run)。
