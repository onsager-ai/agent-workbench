---
title: CLI 参考与回滚
description: 查询 awb 命令、状态字段、退出码和完整回滚步骤。
---

import {EndpointBar, Step, Steps} from '@site/src/components/DocsBlocks';

用 `awb --help` 查看命令列表，用 `awb help COMMAND` 查看某个命令的选项。也可以用兼容命令 `agent-workbench`。

<EndpointBar />

## 命令 {#commands}

| 命令 | 用途 |
| --- | --- |
| `awb setup` | 下载公开技能并应用用户级配置。 |
| `awb install` | 用已安装的技能应用或刷新配置。 |
| `awb update` | 更新现有技能并重新应用配置。 |
| `awb status [--json] [--verbose]` | 查看配置、钩子和 Codex 钩子信任状态。 |
| `awb lanes [--cwd PATH] [--json]` | 列出打开的拉取请求和本地 worktree。 |
| `awb trust` | 查看 Codex 钩子，确认后记录对受管理钩子的信任。 |
| `awb uninstall` | 移除 AWB 管理的配置，保留你自己的内容。 |
| `awb workers [--cwd PATH]` | 查看实际生效的 Worker 配置。 |
| `awb prune [--repo PATH] [--json]` | 列出可清理的本地 worktree 和分支。加上 `--apply` 才会删除。 |
| `awb ops thermal` | 查看温度管理命令。`now` 读取温度，`gate` 在温度约束下执行命令，`status` 查看状态，`install` 和 `uninstall` 管理可选的日志记录器。 |
| `awb ops run-once JOB` | 在启用了用户级 systemd 和 cgroup v2 CPU 配额的 Linux 上执行一次已配置的任务。 |
| `awb rules test` | 试运行仓库策略规则。 |
| [`awb decide`](./decide-config.md) | 从标准输入读取一个 JSON 对象或数组，输出 JSON 格式的决策建议。 |
| `awb escalate` | 团队功能，用于上报待决事项或阻塞。 |
| `awb share` | 团队功能，通过已配置的私有存储传输文件。 |
| `awb triage` | 团队功能，用于查看本地 Claude 提示词分流报告。 |
| `awb version` 或 `awb --version` | 显示启动器版本。 |

在子命令前加 `--home <path>` 可指定主目录。通过 npm 启动器执行 `setup` 时，可用 `--skills-cmd <command>` 指定技能管理命令。更新非默认主目录时，须在已安装的 Workbench 脚本（`workbench.mjs`）上显式指定该选项。

## 状态与钩子信任 {#status-and-trust}

`awb status --json` 包含 `installed_release`、`available_release`、旧版字段 `installed_version` 和 `available_version`，以及 `codex_hooks` 和 `codex_trust`。旧配置可能返回 `installed_release: null`。

请亲自用 Codex 的 `/hooks` 查看并批准钩子，或自己执行 `awb trust`。如果使用自定义 Codex 主目录，请用 `/hooks`。

## 退出码与 Linux 温度管理 {#exit-codes}

- `0` 表示成功，查看帮助或版本也返回此值。
- `1` 表示执行失败，例如命令依赖的安装文件缺失。安装也会原样返回子进程的失败码。
- `2` 表示用法有误，例如子命令不存在或缺少选项值。
- 温度管理依赖 Linux、受支持的 sysfs 温度传感器、`flock` 和 `setsid`。可选日志记录器依赖用户级 systemd。相关退出码包括 `64`（用法错误）、`69`（平台或传感器不受支持）、`75`（超过温度阈值或温度读取失败）和 `124`（执行超时）。受监控的命令正常结束时，返回该命令的退出码。

## 回滚安装 {#rollback}

<Steps>
<Step number={1} title="移除可选的 Linux 温度日志记录器">

仅在启用了记录器时执行。已有的温度日志会保留。

```sh
awb ops thermal uninstall
```

</Step>
<Step number={2} title="移除 AWB 管理的配置">

回滚受管理的指令、设置和钩子，保留你自己的编辑。

```sh
awb uninstall
```

</Step>
<Step number={3} title="移除 AWB 分发的技能">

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
