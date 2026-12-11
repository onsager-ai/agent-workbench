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

结构化规则命令只试算决定，不授予权限，也不计算仓库重试上限。已安装的钩子仍执行现行检查。在单独的演示路径中，原本允许的 T3 委派如果命中 `demo-worker-dispatch` 的拒绝规则，可能写入一条 `would-deny` 观察记录。日常 Worker 选型和返工上限请在 [workers.yml](./workers-config.md) 中设置。[规则约定与上线方式](https://github.com/onsager-ai/agent-workbench/blob/main/docs/v0.3-policy-contract.md)
