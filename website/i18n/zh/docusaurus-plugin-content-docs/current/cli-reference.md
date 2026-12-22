---
title: CLI 参考
description: 查询 awb 命令、状态字段和退出码。
---

import {Step, Steps} from '@site/src/components/DocsBlocks';

运行 `npm install -g @onsager/awb` 即可安装 `awb` 和 `agent-workbench` 两个命令。用 `awb --help` 查看命令列表，用 `awb help COMMAND` 查看某个命令的选项。

## 命令 {#commands}

| 命令 | 用途 |
| --- | --- |
| `awb setup` | 下载公开技能，应用共享指令并注册钩子。 |
| `awb install` | 直接应用磁盘上的技能和配置。 |
| `awb update` | 更新已安装的技能并重新应用配置。要更新 CLI，请用 [npm](./upgrade-rollback.md#upgrade)。 |
| `awb status [--json] [--verbose]` | 查看配置、钩子和 Codex 钩子信任状态。 |
| `awb lanes [--cwd PATH] [--json]` | 列出打开的拉取请求和本地 worktree。 |
| `awb trust` | 为 AWB 安装的 Codex 钩子写入信任记录，无需再次确认。 |
| `awb uninstall` | 移除 AWB 管理的配置，保留你自己的内容。 |
| `awb workers [--cwd PATH]` | 查看实际生效的 Worker 配置。 |
| `awb prune --repo PATH [--json]` | 预览指定仓库中符合清理条件的本地 worktree 和分支。 |
| `awb ops thermal` | 查看温度管理命令。`now` 读取温度，`gate` 在温度约束下执行命令，`status` 查看状态，`install` 和 `uninstall` 管理可选的日志记录器。 |
| `awb ops run-once JOB` | 在启用了用户级 systemd 和 cgroup v2 CPU 配额的 Linux 上执行一次已配置的任务。 |
| `awb rules test` | 试运行仓库策略规则。 |
| [`awb decide`](./decide-config.md) | 从标准输入读取一个 JSON 对象或数组，输出 JSON 格式的决策建议。 |
| `awb escalate` | 团队功能，用于上报待决事项或阻塞。 |
| `awb share` | 团队功能，通过已配置的私有存储传输文件。 |
| `awb triage` | 团队功能，用于查看本地 Claude 提示词分流报告。 |
| `awb version` 或 `awb --version` | 显示启动器版本。 |

在子命令前加 `--home <path>` 可指定主目录。通过 npm 启动器执行 `setup` 时，可用 `--skills-cmd <command>` 指定技能管理命令。更新非默认主目录时，须在已安装的 Workbench 脚本（`workbench.mjs`）上显式指定该选项。

## 清理范围 {#cleanup-scope}

`awb prune --repo PATH` 用于预览待清理项。批量执行 `--apply` 会重新查询 PR，并重新判断整个仓库里哪些分支和 worktree 符合清理条件。它可能删除预览后才符合条件、尚未检查的 worktree 或分支。在 Linux 上，还可能清理失效的 worktree 注册记录。

清理 worktree 或分支前先预览，包括 PR 合并后的常规清理和整个仓库范围内的清理。逐一检查受影响的路径，包括已跟踪文件的改动、未跟踪文件和被 Git 忽略的文件。逐项确认远端交付情况、是否仍在使用或被引用，以及能否在授权范围内安全删除。每次用 Git 命令删除一个已核实的 worktree 或分支，并明确指定目标。

## 状态与钩子信任 {#status-and-trust}

`awb status --json` 包含 `installed_release`、`available_release`、旧版字段 `installed_version` 和 `available_version`，以及 `codex_hooks` 和 `codex_trust`。旧配置可能返回 `installed_release: null`。

使用默认 Codex 主目录时，`awb setup`、`awb install` 和 `awb update` 会自动信任由 AWB 管理的 Codex 钩子。若仍有钩子未受信任，请先[检查信任记录](./troubleshooting.md#codex-trust)。确认后可运行 `awb trust`。该命令失败时会以状态码 `1` 退出，并列出仍未受信任或无法验证的 AWB 钩子。

## 退出码与 Linux 温度管理 {#exit-codes}

- `0` 表示成功，查看帮助或版本也返回此值。
- `1` 表示执行失败，例如命令依赖的安装文件缺失。安装也会原样返回子进程的失败码。
- `2` 表示用法有误，例如子命令不存在或缺少选项值。
- 温度管理依赖 Linux、受支持的 sysfs 温度传感器、`flock` 和 `setsid`。可选日志记录器依赖用户级 systemd。相关退出码包括 `64`（用法错误）、`69`（平台或传感器不受支持）、`75`（超过温度阈值或温度读取失败）和 `124`（执行超时）。受监控的命令正常结束时，返回该命令的退出码。

如需卸载 AWB，请按[卸载步骤](./upgrade-rollback.md#uninstall)操作。
