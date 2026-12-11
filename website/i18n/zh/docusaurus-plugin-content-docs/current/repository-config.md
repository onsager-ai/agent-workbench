---
title: 仓库配置（.awb.yml）
description: 为仓库声明更严格的策略，并通过试算查看规则结果。
---

把 `.awb.yml` 放在 Git 工作树根目录，就可以为仓库声明更严格的策略，并试算哪些规则会命中。

## 文件位置与字段 {#schema}

每个 Git 工作树只读取根目录下的一份配置，链接工作树也一样。读取器要求显式传入目录，向 Git 确认它是工作树根目录，然后从普通文件中读取最多 64 KiB。配置不允许使用符号链接、重复的键或规则 ID、未知字段、引入其他文件的指令，以及例外条款。

| 字段 | 允许的值 |
| --- | --- |
| `version` | 必填，整数 `1`。 |
| `rules` | 可选，由 `{id, decide}` 条目组成。每个 ID 必须已在上游定义。规则可以保持原决定，也可以从 `allow` 到 `ask` 再到 `deny` 逐步收紧。 |
| `policy.max_auto_rework` | 可选，非负整数。仓库策略解析器要求上游显式设置重试上限，仓库的值不能超过该上限。 |

试算结构化规则时，AWB 依次叠加随包规则、本机 `workers.yml` 中的规则，以及仓库覆盖项。本机规则包含 `id`、`action`、`when`、`decide` 和 `reason`。可以新增规则 ID，也可以收紧已有 ID 的决定，操作和匹配条件须保持等效。配置档案、个人技能文件和 Worker 配置片段不参与规则合并。

## 在工作树根目录试算 {#dry-run}

在[本机 workers.yml](./workers-config.md#files) 的 `policy.rules` 下加入这条规则。

```yaml
policy:
  rules:
    - id: example-worker-schedule
      action: schedule.write
      when:
        senderRole: worker
        scheduleOperation: create
      decide: ask
      reason: Ask before a Worker creates a schedule.
```

在工作树根目录保存以下 `.awb.yml`。

```yaml
version: 1
rules:
  - id: example-worker-schedule
    decide: deny
```

```sh
awb rules test --action schedule.write --repo . \
  --facts '{"senderRole":"worker","scheduleOperation":"create"}' --show-origin
```

预期结果为 `deny`。加上 `--show-origin` 后，AWB 会列出命中规则的位置及被覆盖的上游决定。

## 实际生效范围 {#runtime}

试算命令会输出[规则决定和执行效果](#rule-contract)，不授予权限。已安装的[策略钩子](./policy-hooks.md)继续执行原有检查，仓库重试上限也仍由单独的逻辑计算。日常 Worker 选型和返工上限请在 [workers.yml](./workers-config.md) 中设置。

## 规则如何匹配与生效 {#rule-contract}

一条规则的 `when` 中所有条件都要满足才算命中。单个值要求相等，非空列表则要求实际值在列表里。每种操作都有自己接受的事实字段和类型。校验会拒绝未知字段或取值、重复 ID，以及空的条件映射或列表。

多条规则命中时，以最严格的决定为准。默认决定为 `allow`，仍受已安装的钩子限制。试算会分别显示规则决定和执行效果。如果缺失的事实可能使决定更严格，或命中的 `ask` 需要向人发起确认，执行效果会标为 `unenforced`。用 `--show-origin` 可以查看每条胜出规则的文件位置，以及它覆盖的决定。

### 试跑委派规则演示 {#dispatch-demo}

在测试工作树中，把 `{id: demo-worker-dispatch, decide: deny}` 加到 `.awb.yml` 的 `rules` 下，再运行以下命令。

```sh
awb rules test --action worker.dispatch --fixture demo --repo .
```

演示使用内置的一组规则。原本允许的 T3 委派如果命中演示中的拒绝规则，AWB 可能会在本机拒绝日志中写入一条 `would-deny` 记录，钩子仍按原有决定执行。`awb status` 不会把这类观察记录计入实际拒绝次数。
