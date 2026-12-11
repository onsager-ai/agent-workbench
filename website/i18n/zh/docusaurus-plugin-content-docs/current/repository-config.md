---
title: 仓库配置
description: 为仓库声明更严格的策略，并通过试算查看规则结果。
---

v3 仓库配置放在 Git 工作树根目录的 `.awb/config.yml`，只能在已选档案的生效策略上继续收紧。当前 AWB 命令和钩子具体读取哪个文件，见[迁移与生效范围](#runtime)。

## 文件位置与字段 {#schema}

v3 加载器从 Git 确认的工作树根目录读取普通文件，支持链接工作树，文件大小上限为 64 KiB。`.awb` 和 `config.yml` 都不能是符号链接。重复的键或规则 ID、YAML 别名、空值以及下表之外的字段都会报错。没有文件时沿用上游策略。

| 字段 | 允许的值 |
| --- | --- |
| `version` | 必填，整数 `3`。 |
| `policy.rules` | 对于已有 ID，只填写 `{id, decide}`。决定可以保持原样，也可以按 `allow`、`ask`、`deny` 的顺序收紧。新增 ID 时必须提供完整规则，包括 `id`、`action`、`when`、`decide: deny` 和 `reason`。 |
| `policy.max_auto_rework` | 非负整数，不能超过当前生效的上限。设为 0 可关闭自动返工。 |
| `policy.thread_limits` | 支持 `list_limit`、`read_limit` 和 `run_limit`。取值必须为正整数，且不能超过上游生效的上限，包括内置上限。省略的字段沿用上游值。 |

例如，v3 加载器读取以下配置后，该仓库的自动返工次数上限为 0。

```yaml
version: 3
policy:
  max_auto_rework: 0
```

## 迁移与生效范围 {#runtime}

新旧文件名并存一个版本。v3 共享加载器接受 `.awb/config.yml`。目前 `awb rules test` 和记录委派观察结果的钩子仍只读取工作树根目录下的 v1 文件 `.awb.yml`。结构化规则试算读取旧文件时会打印警告。旧版格式可在顶层 `rules` 中覆盖已有规则 ID，旧版策略解析器也允许调低上游显式设置的 `policy.max_auto_rework`。

只要还在用这些命令或钩子，就保留旧文件。切换到 v3 读取方式时，由仓库维护者把版本改成 `version: 3`，将 `rules` 移到 `policy` 下，再保存为 `.awb/config.yml`。安装和更新都不会改写仓库文件。

仓库规则目前只用于观察。试算会输出规则决定，委派钩子在命中内置演示规则时可以记录 `would-deny`。工具调用仍由现有的[策略钩子](./policy-hooks.md)处理。

## 用旧版读取方式试算规则 {#dry-run}

试算依次合并随包规则、用户规则和仓库覆盖项。用户规则可以新增 ID，也可以在操作和匹配条件保持等效的前提下收紧已有决定。配置档案、团队配置和片段不参与规则合并。

在[用户 config.yml](./workers-config.md#files) 的 `policy.rules` 下加入以下规则。

```yaml
policy:
  rules:
    - id: example-worker-schedule
      action: schedule.write
      when:
        senderRole: worker
        scheduleOperation: create
      decide: ask
      reason: 创建计划任务前先征得同意。
```

要用当前 CLI 试算，在工作树根目录下将以下 v1 示例保存为 `.awb.yml`。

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

预期决定为 `deny`。`--show-origin` 会显示生效规则的位置以及被覆盖的上游决定。

## 规则如何匹配与生效 {#rule-contract}

一条规则的 `when` 中所有条件都要满足才算命中。单个值要求相等，非空列表则要求实际值在列表里。每种操作都有自己接受的事实字段和类型。校验会拒绝未知字段或取值、重复 ID，以及空的条件映射或列表。

多条规则命中时，以最严格的决定为准。默认决定为 `allow`，仍受已安装的钩子限制。试算会分别显示规则决定和执行效果。如果缺失的事实可能使决定更严格，或命中的 `ask` 需要向人发起确认，执行效果会标为 `unenforced`。用 `--show-origin` 可以查看每条胜出规则的文件位置，以及它覆盖的决定。

### 试跑委派规则演示 {#dispatch-demo}

在测试工作树中，把 `{id: demo-worker-dispatch, decide: deny}` 加到同一份 v1 文件的 `rules` 下，再运行以下命令。

```sh
awb rules test --action worker.dispatch --fixture demo --repo .
```

演示使用内置的一组规则。原本允许的 T3 委派如果命中演示中的拒绝规则，AWB 可能会在本机拒绝日志中写入一条 `would-deny` 记录，钩子仍按原有决定执行。`awb status` 不会把这类观察记录计入实际拒绝次数。
