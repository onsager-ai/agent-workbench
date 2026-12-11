---
title: 故障排查
description: 查看安装状态、检查 Codex 钩子信任，并处理常见的策略拒绝。
---

先用 `awb status` 查看安装配置和钩子信任状态。如果某项操作被拦截，再按钩子的拒绝原因处理。

## 查看状态 {#status}

```sh
awb --version
awb status
awb status --json
```

| 状态 | 排查方式 |
| --- | --- |
| 尚未完成安装 | 针对编码客户端实际使用的主目录运行[安装命令](./install.md)。 |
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

Codex CLI 0.141 及以上版本可以运行 AWB 钩子。默认 Codex 配置目录存在时，安装过程会登记钩子。`codex_hooks` 中显示 `applied` 的钩子，仍可能需要在 `codex_trust` 中确认。

在 Codex 中打开 `/hooks`，亲自查看并批准对应条目。也可以在终端运行 `awb trust`，看过提示后再确认。如果使用自定义 Codex 主目录，或信任状态显示 `modified`，请通过 `/hooks` 检查。应用安装或配置更改后，新开一个会话。

## 仓库配置警告

规则试算和记录委派观察结果的钩子都读取 Git 工作树根目录下的 `.awb/config.yml`。在一个版本的过渡期内，如果只有旧文件 `.awb.yml`，或者两个文件的设置一致，AWB 都会发出警告。设置不同就视为冲突，AWB 会拒绝加载这一层仓库配置。请在 `.awb/config.yml` 中保留正确的设置，并提交删除旧文件的变更。具体步骤见[仓库配置迁移](./repository-config.md#runtime)。

试算会在终端输出详细的诊断信息。钩子会在本地拒绝日志中写入 `repository-warning` 事件，其中包含警告代码，以及能确定时的配置文件名。警告代码有 `legacy-only`、`equivalent`、`conflict`、`invalid` 和 `timeout`。如果 Git 在两秒内未能找到工作树根目录，`awb rules test` 会提示已跳过仓库配置层。钩子警告不影响工具调用的决定，也不会计入拒绝次数。

## 处理常见拒绝 {#denials}

先读钩子返回的原始提示。AWB 还会按 UTC 日期在状态根目录下的 `agent-workbench/denials/YYYY-MM-DD.jsonl` 记录拒绝事件。状态根目录依次取 `AGENT_WORKBENCH_STATE_HOME`、`XDG_STATE_HOME`、`~/.local/state`。通过记录中的 `rule` 字段定位检查项。

| 拒绝规则 | 怎么继续 |
| --- | --- |
| `protected-branch` | 基于 `origin/main` 或仓库的远端默认分支创建任务分支，在任务分支上工作。通过经过批准的合并流程集成改动。 |
| `github-polling` 或 `sleep-loop` | 单次查询状态。有 PR 监听工具时使用该工具，也可以等 CI 发出正常通知。 |
| `manager-work-limit`、`manager-edit`、`manager-shell-write` 或 `codex-shell-approval` | 把工作委派给可写的 Worker。如果需要由 Manager 直接处理，先取得批准再重试。 |
| `dispatch-approval` | 选择适合任务的已配置档位，或取得批准后按钩子提示在任务说明中引用批准记录。 |
| `inherited-model`、`model-override` 或 `worker-config` | 用 `awb workers --cwd PATH` 核对当前档案。具名 Claude Worker 使用已安装的档位定义，Codex 和 T3 委派时显式指定配置中的模型。如果生成的代理文件或编译后的配置缺失或过期，运行 `awb install`。 |
| `read-only-worker` 或 `delegation-isolation` | 用共享工作区模式委派给只读 Worker，让它在回复中报告发现。需要修改文件时，另行委派给可写 Worker。 |

各客户端的工具覆盖范围见[策略钩子参考](./policy-hooks.md)。
