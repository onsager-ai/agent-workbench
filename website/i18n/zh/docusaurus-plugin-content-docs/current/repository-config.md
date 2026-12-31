---
title: 仓库配置
description: 为 Git 工作树收紧策略，在启用强制执行前试算结果。
---

把仓库限制写在 Git 工作树根目录的 `.awb/config.yml`。AWB 0.6.0 可以用 `awb rules test` 试算类型化规则。要在实际调用中应用规则，请先[确认安装的版本支持并启用强制模式](./workers-config.md#typed-rule-rollout)。在强制模式下，AWB 会检查会话所在的最近一层 Git 工作树。如果工具支持指定工作目录，AWB 还会检查该目录所在的工作树。任意一边都能拦截调用。调用者的策略和线程读取上限仍由会话所在目录决定。

例如，在项目 A 的会话里启动 shell，指定项目 B 为工作目录。AWB 会按照两个项目各自的配置分别检查。即使两边的规则同名，A 中命中的拒绝规则在 B 中仍然有效。钩子无法预知脚本启动后会进入哪些目录。要限制进程实际能访问的目录，还需要客户端提供原生隔离。

## 文件位置和格式 {#schema}

如果文件工具指定的工作目录还没创建，AWB 会从最近一级已经存在的父目录向上查找工作树。在强制模式下，如果路径中有失效的符号链接，无法确定工作树，AWB 会拦截调用。

如果你用 Git 管理主目录，AWB 加载仓库策略时会跳过个人配置 `.awb/config.yml`，也会跳过能识别出的同一文件的硬链接。如果 Windows 无法确认两者是同一份文件，AWB 会按仓库策略校验该文件。在强制模式下，个人配置专用的字段可能导致调用被拦截。请在项目工作树中单独配置项目限制。

读取器最多从普通文件中读取 64 KiB，支持 Git 链接工作树。`.awb` 和 `config.yml` 都不能是符号链接。配置也不能包含重复的键或规则 ID、YAML 别名、空值或下表以外的字段。没有仓库配置文件时，沿用上层策略。

| 字段 | 允许的取值 |
| --- | --- |
| `version` | 必填，整数 `3`。 |
| `policy.rules` | 覆盖已有 ID 时只填 `{id, decide}`。决定可以保持原样，也可以按 `allow`、`ask`、`deny` 的顺序收紧。从 `allow` 改成 `ask` 后，如果钩子无法取得审批，就会拦截调用。新增 ID 时必须填写完整规则，包括 `id`、`action`、`when`、`decide: deny` 和 `reason`。 |
| `policy.max_auto_rework` | 不超过上层生效上限的非负整数。读取器会校验该值。实际自动返工次数不受仓库里的这一项控制。 |
| `policy.thread_limits` | 为 `list_limit`、`read_limit` 或 `run_limit` 指定正整数，且不得超过上层限制和内置上限。省略的字段沿用上层值。在强制模式下，覆盖范围内的 T3 线程读取和列表调用会按这些上限触发提醒。 |

## 迁移和生效范围 {#runtime}

迁移期间，AWB 也读取工作树根目录下的 v1 文件 `.awb.yml`。旧版文件可以覆盖已有规则的决定，不支持 `thread_limits`。两个文件的设置一致时，AWB 使用 `.awb/config.yml`。试算会提示使用了旧文件。如果两个文件的设置不同，试算会报告冲突。

将版本改为 `version: 3`，把顶层的 `rules` 移到 `policy` 下，再提交新的 `.awb/config.yml`，同时删除 `.awb.yml`。仓库里的受版本控制文件由维护者修改。安装和更新不会改写它们。在强制模式下，如果仓库策略无效、有冲突或无法安全读取，钩子可能拦截覆盖范围内的调用。参见[钩子生效范围和审计记录](./policy-hooks.md#live-settings)。

## 试算仓库规则 {#dry-run}

AWB 按 ID 合并类型化规则，先读取随 AWB 分发的规则，再应用用户配置中的规则。用户可以新增 ID，也可以在保持操作和匹配条件等价的前提下收紧已有规则。团队文件、配置片段和配置档案不定义类型化规则。选中的配置档案提供各项上限的基准值。最后应用仓库层，仓库只能增加限制。

如果要禁止 Manager 在某个工作树里新建计划，先在[用户配置文件](./workers-config.md#files)中加入以下规则。

```yaml
policy:
  rules:
    - id: example-manager-schedule
      action: schedule.write
      when:
        senderRole: manager
        scheduleOperation: create
      decide: allow
      reason: 默认沿用已安装的计划任务检查。
```

在工作树根目录下，将以下限制保存为 `.awb/config.yml`。

```yaml
version: 3
policy:
  rules:
    - id: example-manager-schedule
      decide: deny
```

```sh
awb rules test --action schedule.write --repo . \
  --facts '{"senderRole":"manager","scheduleOperation":"create"}' --show-origin
```

预期结果为 `deny`。`--show-origin` 会列出最终规则所在的位置，以及它覆盖的上层决定。启用强制模式后，覆盖范围内的新建计划调用即使通过了内置调度检查，也会被这条仓库规则拦截。

## 规则匹配 {#rule-contract}

规则的 `when` 中所有条件都必须匹配。单值要求相等，非空列表中任意一个值匹配即可。每种操作都有规定的字段和类型。校验会拒绝未知字段或取值、重复 ID，以及空的条件映射或列表。

多条规则匹配时，取最严格的决定。默认决定为 `allow`，调用仍须通过已安装的检查。试算会分别给出规则决定和预期效果。命中 `ask`，或者缺少可能导致更严格决定的字段时，试算会显示 `unenforced`。在强制模式下，如果钩子无法落实 `ask` 所需的审批，或无法核实排除更严格决定所需的信息，就会拦截覆盖范围内的调用。

- `inbox.send` 支持 `senderRole`、`senderThread`、`senderEnvironment`、`recipientRole`、`recipientThread`、`recipientEnvironment`、`sendMode` 和 `messageKind`。布尔字段包括 `toChief`、`intakeEnabled`、`hasFinalFooter`、`hasChiefReference` 和 `hasValidEta`。
- `schedule.write` 支持 `senderRole`、`senderThread`、`senderEnvironment` 和 `scheduleOperation`。操作的取值为 `create`、`update`、`pause`、`run` 和 `delete`。
- `agent.tool.invoke` 支持 `senderRole`、`harness`、`tool`、`toolFamily`、`model` 和 `provider`。工具名按规范化后的完整名称匹配，例如 `delegate_task`。工具类别包括 `file`、`shell`、`browser`、`delegation`、`mcp` 和 `other`。钩子能从请求中提取明确指定的目标时，才会填入模型和提供方信息。对于能识别的 T3 模型选择，`provider` 指提供方实例 ID。

### 委派规则演示 {#dispatch-demo}

`awb rules test --action worker.dispatch --fixture demo --repo .` 使用 CLI 内置的示例演示规则优先级。可以在临时工作树的 `policy.rules` 下加入 `{id: demo-worker-dispatch, decide: deny}`，观察试算决定如何从 `ask` 变成 `deny`。正式使用仓库配置前请移除此示例。该演示只输出试算结果。
