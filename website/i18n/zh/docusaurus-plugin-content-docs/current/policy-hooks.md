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
| 定时任务 | 已登记的 Claude、Codex 和 Antigravity Manager 可以在当前 T3 项目和会话里设置定时任务。钩子会校验任务绑定的项目和会话，检查任务列表里已有的重复项，并根据 T3 的运行记录拦截尚未结束时的手动重跑和定时运行中的新调度。Worker 和身份不明的调用方不能创建定时任务、唤醒或常驻自动化。只读 Worker 可以查看任务列表。 |
| 用量和工作量 | GitHub 等待命令可以触发提示。Claude 和已登记的 Codex Manager 每轮超过五次计数调用时提示，Antigravity Manager 超过八次时提示。通过实际使用数据评估模型、计划任务和工具的成本。 |
| 常规工作 | 编辑、shell 写入、模型、推理强度、T3 查询范围、消息路由与页脚格式遵循可调整的默认做法，由原生权限和工具校验决定能否执行。 |

钩子识别受支持的工具和常见 shell 命令。其他路径由原生沙箱、工具权限和仓库分支保护处理。[排查钩子拒绝](./troubleshooting.md#denials)

在 POSIX heredoc 中，钩子把可识别的 `cat`、Codex 和 `gh pr create --body-file -` 输入当作数据，并检查交给 shell 解释器执行的脚本。钩子也会检查未加引号的 heredoc 中的命令替换，以及结束标记之后的命令。Git 检查使用本地元数据。如果前面的命令可能改变工作目录、引用或上游跟踪配置，后续的 push 或 reset 可能无法判定。对使用常规远端跟踪 refspec 的指定远端 fetch，钩子仍可检查后续 `git reset --mixed HEAD` 操作所在的分支。对于 push，如果钩子仍能验证远端配置，可以通过明确指定远端和目标引用消除歧义。

钩子会逐一检查 shell 调用里可识别的 Codex 调用，以及 T3 批量创建的各个线程。模型需要审批时，把审批记录写进该次调用的任务说明或该线程的提示词。T3 启动调用沿用当前模型时，钩子检查调用方已记录的模型。

## 用 YAML 限制单个工作区 {#declarative-guard}

`guard` 需要 AWB 0.6.0 或更高版本。它会检查**每次工具调用**，只放行能识别的结构化文件操作。Shell 命令、任务委派和 MCP 工具都会被拒绝。只给专门处理文件的会话或工作区启用这条钩子。

假设有个角色负责维护公开文档。把下面的策略保存在仓库外的 `~/agents.yml`，然后在已有 `docs/` 目录的仓库根目录执行命令。

```yaml
resources:
  pages: { type: filesystem.file, root: $task.workspace, path: 'docs/**' }
  private: { type: filesystem.file, root: $task.workspace, path: 'docs/private/**' }
agents:
  writer:
    can:
      - { action: read, resource: pages }
      - { action: write, resource: pages }
    deny:
      - { action: write, resource: private }
```

```sh
awb policy check ~/agents.yml
awb policy guard claude writer "$PWD" ~/agents.yml
```

这个角色可以修改 `docs/start.md`。如果同一批操作还会改动 `docs/private/notes.md`，整批都会被拒绝。新建缺失的目录需要单独授予 `filesystem.directory` 的 `create` 权限。这个例子仍然允许读取非公开文档。

1. 检查草稿。输出中的 `runs` 列出各 Worker 选用的整套运行配置，未指定时沿用默认配置。选项只显示名称，空值表示没有配置运行方式。Manager 沿用当前模型。检查草稿不会启动 Worker。基础文件后可追加限制文件来收紧权限，所有文件合计不能超过 1 MiB。
2. 核对生成的 JSON。它固定了编译后的策略摘要、角色、工作区、文件路径和可执行文件路径。请使用安装位置稳定的版本。把其中的 `PreToolUse` 条目追加到智能体无法修改的配置中，保留原有钩子、客户端权限和 [Codex 信任检查](./troubleshooting.md#codex-trust)。
3. 策略文件缺失或摘要变化时，钩子会拒绝调用。可以恢复原策略，也可以核对新策略后重新生成配置。要停用这项限制，只需删除追加的条目。

| Unix 客户端 | 钩子能识别的结构化调用 |
| --- | --- |
| `claude` | 读取、写入、编辑、批量编辑文件和编辑笔记本 |
| `codex` | 本地 `apply_patch` 操作，移动文件时同时检查源路径和目标路径 |
| `antigravity` | 新建、写入、替换和删除文件。身份未经确认的 Worker 仍然只读。 |

钩子可以拒绝请求。只有可信宿主能核验任务分配，并在写入期间持续隔离目标。Linux 执行器支持在已有目录中执行 Claude 的 `Write` 和 `Edit`、Codex 的新增文件和能唯一精确匹配的更新，以及 Antigravity 的 `write_to_file`。写入前会先检查整批操作。遇到 I/O 错误时，可能已有部分内容写入。配置钩子不会自动接入宿主执行器。Windows 和 Copilot 暂不支持这项过滤功能。

### 只允许指定的 T3 Worker 运行通过检查 {#t3-run-guard}

假设写文档的 Worker 和只读的审阅者用的是同一个模型。要拦住其他运行发起的调用，可以在上例的 `agents.writer` 下加上这一行。请按 T3 的实际配置填写提供方实例和模型。如果用 Codex，把 `harness` 和命令里的 `claude` 都改成 `codex`。

```yaml
run: { via: t3, instance: claude, harness: claude, model: claude-sonnet-4-6 }
```

从宿主的委派记录中找到这个 Worker 本次运行的 ID，赋给 `RUN_ID`。不要从提示词或补丁中提取 ID。

```sh
awb policy guard --t3-run "${RUN_ID:?请设置 T3 Worker 的运行 ID}" claude writer "$PWD" ~/agents.yml
```

命令只输出 JSON，不会启动 Worker 或注册钩子。注册后，钩子会在每次调用前核对 T3 的本地记录。原生会话必须唯一对应到指定的、仍在运行的 Worker。父子线程必须属于同一个项目，提供方实例和模型也要与角色配置一致。查不到记录或无法唯一匹配时，钩子会拦截调用。

收到审阅意见或从中断中恢复后，先检查已有改动，避免重复写入。如果 T3 启动了新一轮运行，请重新核对任务分配，用新的运行 ID 生成并替换原来的钩子条目。审阅者仍然只读。

运行 ID 匹配不会授予写权限。钩子无法核实底层模型服务商（`run.llm_provider`）和运行参数（`run.options`）。宿主需要核实这两项配置，并确保隔离和授权在整个写入过程中持续有效。

## 哪些设置会影响实际调用？ {#live-settings}

安装时，AWB 会把 Worker 配置编译到 `workers.json`。钩子从这里读取 Worker 档位、收件箱路由等设置。即使旧配置里把 `policy.manager_turn_cap_mode` 设为 `block`，Manager 每轮调用次数超限时也只会收到提醒。Stop 钩子会忽略 `policy.stop_classifier`。

下表描述 AWB 在工具执行前做的检查。钩子可以拦截覆盖范围内的调用。放行或仅发出提醒时，调用仍受客户端原生权限约束。消息是否送达、计划是否写入、文件是否修改，都要查看工具或服务的执行结果。

AWB 0.6.0 尚不支持类型化规则的强制执行、`inbox-delivery` 检查，也不支持从智能体策略文件导入轮询提醒设置。使用这些功能前，请[核对安装版本和规则目录](./workers-config.md#typed-rule-rollout)。

| 能力 | 能否配置 | 如何评估 | 何时强制执行 | 如何审计 |
| --- | --- | --- | --- | --- |
| 内置收件箱投递检查 | 固定 | 钩子核对投递地址和投递模式 | 即使处于预览模式，覆盖范围内的发送和队列投递变更也会在无法核实地址或模式时被拦截 | 拦截记录为 `inbox-delivery` |
| `inbox.send` 类型化规则 | 用户规则和仓库限制 | 用 `awb rules test` 输入对应的条件值 | 在 `enforce` 模式下，适用于钩子覆盖的 T3 文本和附件发送、编辑排队消息，以及把排队消息改为 `steer` 模式 | 实际拦截记录为 `configured-rule` |
| `schedule.write` 类型化规则 | 用户规则和仓库限制 | 用 `awb rules test` 输入对应的条件值 | 在 `enforce` 模式下，适用于钩子覆盖的计划写入 | 实际拦截记录为 `configured-rule` |
| `agent.tool.invoke` 类型化规则 | 用户规则和仓库限制 | 用 `awb rules test` 输入对应的条件值 | 在 `enforce` 模式下，适用于 Claude、Codex 和 Antigravity 钩子收到且支持的工具调用 | 实际拦截记录为 `configured-rule` |
| 内置的 Chief 收件箱提醒 | 基础配置中的收件箱设置 | 钩子核对消息和路由条件 | 提醒本身只提供建议。队列模式、发送者和备用路径仍按现有规则检查。 | 提醒和拦截记录，以及必须写入的备用路径审计凭据 |
| GitHub 轮询提醒 | [运维人员提供的策略文件](./workers-config.md#team-policy)中的 `rules.github-polling` | shell 钩子检查能识别的 GitHub 等待和轮询命令 | 只提醒 | 启用且命中时会写入提醒记录 |
| 工作区钩子 | 单独固定的 `agents.yml` 和钩子配置 | `awb policy check` 校验草稿，钩子检查结构化文件请求 | 注册后，钩子拦截不受支持或未经允许的调用 | 拒绝记录包含 `guard_revision` 和 `declarative-guard` |

类型化规则可以给普通钩子覆盖的调用增加限制。限制何时生效取决于[安装后的规则模式](./workers-config.md#typed-rule-rollout)。工作区钩子在重新生成配置前继续使用原先固定的策略摘要。在使用该钩子的会话中，无法识别的调用、shell 命令、MCP 调用和委派都会被拒绝。

安装支持这些检查的版本后，即使处于预览模式，内置收件箱路由和排队要求也会检查附件发送、排队消息编辑和转为 `steer` 的请求。附件只能自动投递，因此无法发到只接受排队消息的收件箱。编辑后消息仍在队列里。改为 `steer` 时，钩子只能看到立即投递的请求，读不到原消息正文。只有发送文本时钩子才能改写输入。安装中断时，仍可列出和读取队列，但无法修改队列。

## 为角色设置默认权限 {#role-defaults}

写文档的 Worker 经常要读源码来核对示例。假设宿主已经把任务范围限定在一个项目里，希望它能读项目中的源码，只能修改文档，而且不能读写私人笔记，可以这样写基础策略。

```yaml
resources:
  pages: { type: filesystem.file, root: $task.workspace, path: 'docs/**' }
  private: { type: filesystem.file, root: $task.workspace, path: 'docs/private/**' }
agents:
  writer:
    defaults:
      - { resource: filesystem.file, action: read, effect: allow }
    can:
      - { resource: pages, action: write }
    deny:
      - { resource: private, action: read }
      - { resource: private, action: write }
```

宿主核实任务授权覆盖这些操作后，Worker 可以读 `src/api.rs`、改 `docs/api.md`，但不能改 `src/api.rs`，也不能读 `docs/private/notes.md`。

`defaults` 里的 `resource` 填具体的资源类型，`can` 和 `deny` 里则填 `pages` 这样的资源名。只有当角色的 `can` 中没有针对该资源类型和操作的授权时，基础策略才会采用默认值。比如，在上例的 `can` 里加上对 `pages` 的 `read` 授权后，作者就只能读取这些文档，不能再读源代码。没写的资源类型和操作组合默认拒绝。匹配到显式授权后，仍须满足其中的全部条件。显式拒绝始终优先，包括从上级继承的拒绝规则。

限制层可以把某类操作设为 `deny`，即使有匹配的授权也会拦截。限制层不能添加默认允许规则。委派任务始终需要显式授权。宿主还要执行任务范围和客户端原生权限的限制。

**只用 `awb policy guard` 时要注意**，工作区钩子无法核实任务授权，读取文件也需要在 `can` 中明确列出。按上面的配置，钩子会拒绝读取源码。

## 已登记任务的准入规则 {#job-admission}

如果当前主机在 `policy.one_shot_jobs` 中有已登记的任务，钩子可以拦截它识别到的直接 `systemd-run` 调用。符合条件的 T3 Worker 可以单独在前台调用 `agent-workbench ops run-once <job-id>`，运行登记给当前主机和父线程、且仍在有效期内的任务。运行器执行登记的命令，应用 CPU 配额和超时限制，并在配置了温度门槛的主机上检查温度。

任务仍须遵守团队的主机选用和资源规则。在运行线上服务的主机上做重活，或在主机之间大量传输数据前，先核对网络路径（包括共享中继）以及哪些服务可能受影响。通用的 shell 和传输限制由主机及网络控制承担。钩子只检查它能识别的任务和工具调用。

## 策略事件记录 {#event-records}

策略事件以 `awb-hook/v1` 格式逐行写入 JSON。规则记录（包括必需的故障切换审计）写入 `agent-workbench/denials/YYYY-MM-DD.jsonl`，每次钩子执行的记录写入同级的 `agent-workbench/invocations/YYYY-MM-DD.jsonl`，直接放行也会记录。两个文件都按 UTC 日期命名。状态目录依次取 `AGENT_WORKBENCH_STATE_HOME`、`XDG_STATE_HOME` 或 `~/.local/state`。同一次执行先写 `rule` 记录，再写 `invocation` 记录，两者共用一个 `invocation_id`。

| 字段 | 含义 |
| --- | --- |
| `time` | UTC 时间，ISO 8601 格式。 |
| `host` | 客户端标识，沿用旧字段。 |
| `machine` | 操作系统的主机名。 |
| `lane`、`lane_id` | `lane` 是沿用的工作区标签。只有核验了工作线归属才填写 `lane_id`。 |
| `rule` | 稳定的规则 ID。 |
| `group` 和 `outcome` | 在规则记录里，`hard/block` 表示拦截，`monitored/warn` 表示监控，`default/override` 表示偏离默认做法，`hard/override` 表示受保护操作使用了审批。 |
| `decision_ref` | `decision: "approval-used"` 记录中的规范化审批引用。引用不可用时为 `null`。 |
| `harness_session_id`、`turn_id`、`call_id`、`parent_call_id` | 客户端提供的原生标识。缺失时为 `null`。重试时会生成新的 `invocation_id`，原生标识以客户端为准。 |
| `policy_revision` | 计算策略时实际读取的 `workers.json` 字节的 SHA-256。没有可用的策略文件时为 `null`。 |
| `guard_revision` | 启用工作区限制时固定的策略摘要，策略加载失败时也会记录。该钩子拒绝请求时，规则名为 `declarative-guard`。 |
| `provenance` | 每个关联字段的来源、版本和核验状态。T3 标识来自环境提示时，仅供参考。接收端核验注册来源后可填写 `origin_id`。 |

记录只包含元数据。旧记录可能缺少新增字段。`awb status` 读取 `denials` 中的每日文件，每个文件最多读取 9 MiB，统计拦截规则和旧格式的拒绝记录。

用 `awb rules list` 可以查看当前安装版本的内置检查。同一条规则可能适用于多种操作。比如，想知道为什么 Worker 能跟踪 PR，却不能创建周期任务，可以运行以下命令。

```sh
awb rules show worker-automation --json
```

逐项查看 `checks`。跟踪 PR 只会触发提醒，创建周期任务则会被拦截。这里列出的是每种操作的预期处理方式。要排查某次调用，用 `invocation_id` 找到对应的规则记录，再查看客户端返回的结果，确认操作是否实际执行。

启用直接投递的备用路径后，钩子在通过队列检查并成功改写页脚后记录 `decision: "exception-used"`。如果审计写入失败，钩子会以 `chief-routing-failover` 拦截发送。旧日志中，仓库配置诊断可能使用 `decision: "repository-warning"`，并附上警告代码和能确定的文件名。

整个调用通过钩子检查后，只有实际用到审批才记录 `decision: "approval-used"`。对应的规则包括 `manager-edit`、`manager-shell-write`、`browser-grant` 和 `l3-approval`。审批引用支持显式决策编号、T3 短消息编号或 T3 v2 线程链接，日志只保存规范化的标识。钩子按 `(invocation_id, rule, decision_ref)` 去重。调用是否执行或成功需要另外核实。`awb status` 的拒绝统计不计入审批使用记录。

Manager 的回合状态在收到有效的 `Manager work approval:` 行时记录 `approved_at`（ISO 8601 UTC 时间）和 `approval_ref`（规范化引用，无法识别时为 `null`）。Codex 在同一原生回合内收到补充输入时保留这两个字段。新回合会重置它们。审批使用记录中的 `time` 是工具钩子运行的时间，引用字段为 `decision_ref`。

如果 Codex 的 `cmd` 和 `command` 冲突，只有两边都使用同一规则和同一规范化 L3 引用时才记录这次 L3 审批使用。Manager 的 shell 写入审批也要求两边都符合写入提醒的条件。经包装器调用未知的浏览器操作时，如果用到了浏览器授权，审批日志只记录外层工具名，其他日志也不记录未知的内部名称或参数。

## 客户端与平台覆盖范围 {#coverage}

- **Claude Code** 注册通用的 `PreToolUse` 钩子、回合初始化、Stop 页脚提示和部分调用后的检查。
- **Codex CLI** 需要[信任已安装的钩子](./troubleshooting.md#codex-trust)。覆盖指定的 shell、文件补丁、子代理和 T3 调用。
- **Antigravity CLI** 需要在工作区启用钩子。适配器通过 `overwrite` 返回参数修订。
- **Copilot CLI** 可启用受保护 Git 操作的检查。
- **Windows** 使用客户端支持的 PowerShell 路径。文件传输命令需要 POSIX 文件权限。

如需试算仓库策略，参见[规则试算](./repository-config.md#dry-run)。
