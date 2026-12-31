---
title: 故障排查
description: 查看安装状态、检查 Codex 钩子信任，并排查策略事件。
---

如果某项操作被拦截，请按钩子的拒绝原因处理。

## 查看状态 {#status}

仅在使用默认 Codex 主目录（`~/.codex`）时，用 `awb status` 查看安装配置和钩子信任状态。如果 `CODEX_HOME` 指向其他位置，请跳过托管配置的状态检查和安装命令，并保留当前设置。在使用自定义主目录的 Codex 会话中，`/hooks` 只会显示已在该目录注册的钩子。

```sh
awb --version
awb status
awb status --json
```

| 状态 | 排查方式 |
| --- | --- |
| 尚未完成安装 | 使用默认 Codex 主目录运行[安装命令](./install.md)。 |
| `installed_release`、`available_release` | 分别是上次应用配置时的发布版本和当前执行安装逻辑的发布版本。旧记录的 `installed_release` 可能是 `null`。`installed_version` 和 `available_version` 指的是安装状态格式的版本。 |
| `resolved_workers` 显示配置无效、缺失、被修改或过期 | 按报错修正 YAML 或补齐缺失的分发文件，用 `awb workers --cwd PATH` 检查实际配置，再运行 `awb install` 重新生成托管文件。 |
| 客户端设置或钩子存在冲突 | 查看报出的文件和字段。处理冲突的覆盖项或托管条目中的改动后，再运行 `awb install`。 |
| `policy_rules_drift` 为 `drift` | 分发的结构化规则或编译后的规则与已保存的基准不同。检查已安装的技能并重新应用已知可用的配置。`unknown` 表示缺少可用的对照基准。 |

如果 `awb` 指向别的工具，使用 `agent-workbench` 启动器。如果两个命令都找不到，按安装时提示检查 PATH。

## 处理配置错误 {#config-errors}

| 报错 | 处理方法 |
| --- | --- |
| `AWB_HOME must be an absolute path` | 将变量设为绝对路径，或取消设置以使用 `~/.awb`。显式传入 `--home PATH` 时使用 `PATH/.awb`。 |
| 安装或更新时出现 `conflicting setting` 或 `conflicting decision keys` | 将两边的值改为一致，或确认旧文件里已无需要导入的内容后将它移走。见[迁移说明](./upgrade-rollback.md#config-migration)。 |
| `could not open decision key`，或密钥所有者、权限报错 | 恢复报错中指定的文件。在 POSIX 系统上，文件须归当前用户所有，权限须为 `0600`。在 Windows 上，[用 icacls 限制访问](./decide-config.md#config)。修好后重跑失败的命令。 |

## 检查 Codex 钩子的信任状态 {#codex-trust}

Codex CLI 0.141 及以上版本支持 AWB 钩子。AWB 会在默认目录 `~/.codex` 下注册并自动信任自己管理的钩子。运行 `awb status --json`，确认 `setup_state` 为 `applied`，且 `codex_trust` 中的每个托管钩子都显示为 `trusted`。

如果两项状态不一致，先用 `awb status --verbose` 查看详情。AWB 会保留手动修改过的信任记录。请检查有冲突的注册项或信任记录，确认钩子命令无误后，再在 `/hooks` 中逐项批准，或运行 `awb trust` 信任 AWB 管理的钩子。该命令不会再次询问。若有冲突，命令会停止写入并列出问题。解决冲突后，再次检查状态并新开 Codex 会话。

如果 `CODEX_HOME` 指向其他位置，请保留当前设置，跳过 `awb trust`。在该会话中，`/hooks` 只能查看已在此目录注册的钩子。

## 排查仓库策略

请在受影响的工作树中运行[类型化规则试算](./repository-config.md#dry-run)，查看详细的配置诊断。试算发现单独使用旧文件 `.awb.yml`，或者旧文件与 `.awb/config.yml` 的设置一致时，都会提示迁移。如果两个文件有冲突，请在 `.awb/config.yml` 中保留正确的设置，并提交删除旧文件的变更。如果 Git 查找工作树超时，试算会提示跳过了仓库配置层。

实际调用因 `configured-rule` 被拦截时，先查看钩子提示和已安装的模式。命中限制、缺少必须核实的信息，或无法验证强制执行的策略，都可能导致钩子拦截覆盖范围内的调用。请检查最近的工作树中的仓库配置，以及用于生成已安装策略的受信任配置。如需恢复预览模式，请按[模式回退步骤](./workers-config.md#typed-rule-rollout)操作。

## 查看提醒和默认做法

`github-polling` 和 `manager-work-limit` 都是提醒。如果预期会出现 GitHub 轮询提醒却没看到，请核对编译后的[提醒设置](./workers-config.md#team-policy)。查一次 CI 状态后，可用客户端的 PR 监听工具，或等 CI 通知。Manager 的常规编辑和 shell 写入按客户端的原生权限执行。偏离默认做法时，钩子可以留下记录。

## 处理常见拒绝 {#denials}

先读钩子返回的原始提示。AWB 按 UTC 日期在状态根目录下的 `agent-workbench/denials/YYYY-MM-DD.jsonl` 记录规则结果。状态根目录依次取 `AGENT_WORKBENCH_STATE_HOME`、`XDG_STATE_HOME`、`~/.local/state`。新记录中的 `group: hard` 和 `outcome: block` 表示调用被拦截，用 `rule` 字段定位检查项。同一次调用可以同时留下提醒和拦截记录。对于旧记录，`awb status` 仍会把 `decision` 为 `would-deny`、`repository-warning` 和 `exception-used` 的记录排除在拒绝统计之外。[策略事件记录](./policy-hooks.md#event-records)

| 拒绝规则 | 怎么继续 |
| --- | --- |
| `protected-branch-push`、`protected-branch-reset` 或 `force-push` | 基于 `origin/main` 或仓库的远端默认分支创建任务分支。按仓库授权的流程集成改动或重写历史。 |
| `l3-approval` | 选择适合任务的已配置档位。如果所选档位需要审批，先取得本次任务的批准，再在任务说明中写入 `L3 approval: <link to the approval>`。 |
| `worker-config` | 用 `awb workers --cwd PATH` 核对当前配置。如果编译后的配置或生成的代理文件缺失或过期，仅在使用默认 Codex 主目录时运行 `awb install`。 |
| `read-only-worker` 或 `reviewer-isolation` | 用共享工作区模式委派给只读 Worker，让它在回复中报告发现。需要修改文件时，另行委派给可写 Worker。 |
| `one-shot-job` 或 `host-job-admission` | 核对任务登记、执行主机、有效期和父线程。由符合条件的 T3 Worker 单独在前台调用运行器。见[已登记任务的准入规则](./policy-hooks.md#job-admission)。 |

各客户端的工具覆盖范围见[策略钩子参考](./policy-hooks.md)。
