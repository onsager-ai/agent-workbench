[English](README.md) | 简体中文

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/agent-workbench-lockup-dark.svg">
    <img src="docs/brand/agent-workbench-lockup-light.svg" alt="Agent Workbench" width="360">
  </picture>
</p>

# Agent Workbench

Claude Code 和 Codex 这类 AI 编程工具就像工厂。帮你写代码的 AI 工人都在这些工具里运行。Agent Workbench 给工厂加上一套工作规程，告诉跟你对话的 AI 怎么拆任务、怎么派活、干完怎么验收。

AWB 的托管命令 `setup`、`install`、`status`、`trust`、`update` 和 `uninstall` 要求使用默认 Codex 主目录（`~/.codex`）。如果 `CODEX_HOME` 指向其他目录，请保留当前设置，先别运行这些命令。在使用自定义主目录的 Codex 会话中，`/hooks` 只能查看已在该目录注册的钩子。

```sh
npm install -g @onsager/awb
awb setup
```

Agent Workbench 提供可移植的技能和策略钩子，也能记录跨会话、跨机器的交接。

## 为什么要用

让一个会话负责计划、由成本更低的会话执行任务，编码智能体通常能发挥得更好。没有规则时，智能体可能会为小任务选择最贵的模型、忘记你批准过什么，或留下没做完的分支。Agent Workbench 为你的会话提供一套工作流程：

- **主会话规划，Worker 负责实现。** 你对话的会话就是 Manager。它会拆分任务、把每部分交给 Worker subagent（子智能体），并检查结果后再告诉你任务已完成。
- **从低成本开始，需要时再升级。** L1 使用小型、快速、低成本模型处理范围明确的任务。L2 使用能力更强的通用模型，适合研究、技术试验和架构工作。L3 使用能力最强的模型，每项任务都需要你批准。Claude 默认对应 Haiku、Sonnet 和 Opus；可选的 Codex 配置将 Luna + Haiku 对应 L1、Sol + Sonnet 对应 L2、Opus 对应 L3。你也可以在 `workers.yml` 中配置网关或其他 harness 提供的模型。
- **让你快速做决定。** 智能体需要你决定时，会使用当前 harness 的提问工具，并把推荐选项放在最前面。
- **交接信息会保留下来。** Manager 会记录你的需求和已批准的事项，让后续会话或另一台机器能接着处理。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/how-it-works-dark.svg">
    <img src="docs/media/how-it-works-light.svg" alt="你与 Manager 会话对话。它把工作交给 Haiku、Sonnet 或 Opus Worker，检查结果，并将任务交接给其他 Manager。策略 hook 会检查每个步骤。" width="720">
  </picture>
</p>

功能介绍、工作原理和同类项目对比见[概览](docs/overview.md)。

这是设置完成后的真实 Claude Code 会话：Manager 把一个 bug 修复交给 Haiku Worker，之后自行检查 diff、提交和测试。

<img src="docs/media/session.gif" alt="Claude Code 会话：用户要求 Worker 修复一个 off-by-one 错误，Manager 写出任务说明，Haiku Worker 在任务分支上提交修复，Manager 检查 diff、提交和测试后汇报。" width="720">

## 平台支持

| 平台 | 安装 / CLI / Hook | 说明与限制 |
| --- | --- | --- |
| Linux | 完整支持（CI 验证） | 温控和单次任务依赖参考文档所述的 Linux 系统功能。`awb prune` 会预览哪些本地分支和工作树符合清理条件，检查工作树需要 `/proc`。 |
| macOS | 支持（CI 验证） | `awb ops thermal` 和 `awb ops run-once` 仅支持 Linux。macOS 没有 Linux 的 `/proc`，`awb prune` 会跳过工作树，只预览符合条件且没有工作树的分支。Codex 使用 Seatbelt 沙箱。 |
| Windows | 支持（CI 验证） | Codex 指令使用安装程序管理的普通文件副本。PowerShell 命令超出只读允许列表时，Manager 需要审批，只读 Worker 会被拦截。`awb ops thermal` 和 `awb ops run-once` 仅支持 Linux。Windows 没有 Linux 的 `/proc`，`awb prune` 会跳过工作树，只预览符合条件且没有工作树的分支。Codex 使用原生 Windows 沙箱，需要 Linux 内核隔离时请使用 WSL 或 Linux。 |

各平台的限制和替代方案见[参考文档](docs/reference.md#platform-specific-limits)。

清理前请[逐项检查清理目标，包括工作树中被 Git 忽略的文件](skills/host-ops/references/disk.md#choose-what-to-reclaim)。只用 Git 逐项移除已核实且获准清理的目标。批量操作 `--apply` 会重新判断清理条件，可能删除预览中未列出的内容。

## 快速开始

你需要 Linux、macOS 或 Windows、Node.js 22.20 或更高版本、Git，以及已安装并登录的 Claude Code 或 Codex CLI。Codex 钩子要求 Codex CLI 0.141 或更高版本。在 Windows 上，Codex 钩子使用 Windows PowerShell，Claude Code 需要支持 exec 形式的钩子。

以下步骤要求使用默认 Codex 主目录（`~/.codex`）。如果 `CODEX_HOME` 指向其他目录，请保留当前设置并停止操作。

1. 安装 Agent Workbench 的技能和共享设置。

   ```sh
   npm install -g @onsager/awb
   awb setup
   ```

   首次安装也可以用下面这条命令代替全局 npm 安装。

   ```sh
   npx --yes @onsager/awb@latest setup
   ```

   `@onsager/awb` 通过一个小型 JavaScript 启动器选择随包提供的 Rust 可执行文件，其中内置了对应版本的公开技能。npm 包提供 `awb` 和 `agent-workbench` 两个命令。请先处理 setup 报出的 PATH 冲突。如果终端把 `awb` 解析为其他工具，请用 `agent-workbench`。setup 会应用指令和钩子，自动信任 AWB 管理的 Codex 钩子，并复用现有的全局 npm 启动器。如果提示配置 PATH，请按提示操作并新开终端。

   <img src="docs/media/demo.svg" alt="早期版本的终端演示，展示 setup 安装 skill、Worker 子智能体和策略钩子的过程。" width="720">

2. 检查设置。

   ```sh
   awb status --verbose
   awb status --json
   ```

   确认输出为 `Setup: applied`（JSON 中 `setup_state` 为 `"applied"`）。如果 AWB 注册了 Codex 钩子，请确认每条 `Codex <label>` 都显示 `trusted`，也可查看 JSON 中的 `codex_trust`。

3. 启动新的 Manager 会话，使用 harness 自带的 subagent 工具分配工作。设置和配置说明见[参考文档](docs/reference.md)。

在已配置的主机上，`awb update` 重新应用当前版本内置的公开技能、指令、钩子和设置。请保留当前软件包。Linux 上跨版本升级时，请用 `awb upgrade`，并准备经独立校验的平台包、替换软件包时所需的旧版原始归档及固定提交。macOS 和 Windows 需要安排手动迁移。详见[升级和恢复指南](website/i18n/zh/docusaurus-plugin-content-docs/current/upgrade-rollback.md)。

运行 `awb lanes` 查看你发起且仍处于打开状态的 PR，以及本地 worktree。

Claude Pro/Max、ChatGPT Plus/Pro 和 DeepSeek API 的 Worker 配置方法见[Worker 服务商设置指南](docs/worker-provider-setup.md)。Claude Code 和 Codex 都可以直接用自带的子智能体。需要跨服务商分派任务时，可以选用 T3。手动安装 skill、更新、安装到项目本地、使用 `awb prune` 预览清理目标以及详细配置，见[参考文档](docs/reference.md)。设置过程不会安装智能体工具，也不会为 harness 完成身份验证。

使用网关或 CC Switch 的用户，可以复制[通用 Worker 配置](docs/reference.md#neutral-profile-for-provider-switching)，使用普通 Worker 名称，并遵循服务商提供的模型别名。

## 设置会修改什么

设置只会写入你的主目录，不会修改你的代码仓库。

| 路径 | 修改内容 |
| --- | --- |
| `~/.agents/skills`、`~/.claude/skills` | 下方列出的 skill |
| `~/.agents/AGENTS.md` | [共享说明](skills/workbench-setup/assets/AGENTS.md)，从 `~/.claude/CLAUDE.md` 导入，并以标记区块添加到 `~/.codex/AGENTS.md`。这些文件中你自己的文本会保留。 |
| `~/.claude/settings.json` | 策略 hook（见下文）和 300,000 token 的自动压缩目标 |
| `~/.codex/hooks.json` | AWB 管理的策略钩子 |
| `~/.codex/config.toml` | AWB 管理的 Codex 钩子信任记录、自动压缩目标和可选的上下文窗口 |
| `~/.claude/agents` | `haiku`、`sonnet` 和 `opus` Worker subagent |
| `~/.local/bin` | 未使用全局 npm 启动器时，在此安装 `awb` 和 `agent-workbench` |

安装后的策略钩子会检查受支持的操作。

- 拦截可识别的受保护分支推送、强制推送和破坏性的 Git 重置。默认在任务分支上工作。
- 派发 L3 Worker（默认是 Opus）前，须取得本次任务的批准。
- 轮询 GitHub 或 Manager 单轮调用较多时，可以发出提醒。常规编辑和 shell 命令按客户端的原生权限执行。

详见[钩子规则和客户端覆盖范围](website/i18n/zh/docusaurus-plugin-content-docs/current/policy-hooks.md)。

在装有受支持传感器的 Linux 机器上，进行高负载本地工作前运行 `awb ops thermal now`，并用 `awb ops thermal gate -- <command>` 执行任务。如果机器使用用户级 systemd，完成设置后可运行 `awb ops thermal install` 启用后台日志记录。

## 撤销

如果已应用托管配置，且 `CODEX_HOME` 指向 `~/.codex` 以外的目录，请停止操作，保留当前设置、技能和启动器。

如果启用了可选的温度日志记录器，请先运行 `awb ops thermal uninstall`。温度日志会保留。

使用默认 Codex 主目录时，请在启动器和配套技能仍在时撤销托管配置。你自己的修改会保留。

```sh
awb uninstall
```

托管卸载会移除 AWB 管理且未被修改的文件。如果还要移除用 Skills CLI 单独安装的公开技能，请只移除你安装过的 AWB 技能。以下命令适用于五项都装过的情况。

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

如果全局安装了 npm 包，在托管卸载成功后移除。未应用过托管配置时可直接卸载 npm 包。

```sh
npm uninstall -g @onsager/awb
```

## Skills

- **manage-lane** — 维护任务目标、授权和交接。
- **orchestrate-harnesses** — 协调原生 Worker 和 T3 Code Manager。
- **prompt-for-decisions** — 根据证据和权衡说明尚未解决的选择。
- **host-ops** — 在受支持的机器上限制高 CPU 负载，并检查或释放本地磁盘空间。
- **workbench-setup** — 应用共享全局说明，同时保留个人文本。

## 许可证

MIT。详见 [LICENSE](LICENSE)。
