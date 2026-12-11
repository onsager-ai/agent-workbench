---
title: Worker 配置（workers.yml）
description: 为 Worker 选择模型、设置档位限制，并按工作目录启用配置档案。
---

通过 `workers.yml` 指定委派任务使用的模型，并给每个 Worker 档位设置运行限制。

## 配置文件与优先顺序 {#files}

AWB 按以下顺序读取配置。

1. 随技能分发的 `~/.agents/skills/orchestrate-harnesses/workers.yml` 提供版本 2 的默认配置。
2. 如果在 `~/.config/agent-workbench/operator.json` 中设置了 `personalSkill`，AWB 会读取 `~/.agents/skills/<skill-name>/workers.yml` 及该技能下受支持的 `workers.d/*.yml` 片段。
3. 本机配置放在 `~/.config/agent-workbench/workers.yml`。使用当前用户主目录时，如果 `XDG_CONFIG_HOME` 是非空的绝对路径，则改用 `$XDG_CONFIG_HOME/agent-workbench/workers.yml`。通过 `awb --home PATH` 指定其他主目录时，使用该目录下的 `.config`。
4. 最后将选中的配置档案叠加到合并后的基础配置上。AWB 会解析路径并展开 `~`，按顺序选取 `select` 中第一个包含当前工作目录的 `path`。没有匹配项时使用 `profile` 指定的档案，随包默认值为 `codex`。设为 `profile: null` 即可在没有匹配项时直接使用基础配置。

映射按键合并，列表整组替换，把某个档位设为 `null` 会在解析时删除它。`policy.thread_limits` 在多层配置中取更小的上限。个人技能的配置片段只会追加 `policy.schedules`、`policy.manager_threads` 和 `policy.manager_model_pairs`，同一条目不能重复声明。

## 为工作目录指定配置档案 {#example}

把下面的配置保存到本机 `workers.yml`。将示例模型换成 Codex 客户端实际可用的完整 ID，再把路径换成你的工作目录。其他目录仍走默认配置。

```yaml
version: 2
profiles:
  example-work:
    tiers:
      example-fast:
        harness: codex
        model: example-fast-model
        effort: medium
        timeout_s: 1800
    ladder:
      - {level: L1, tiers: [example-fast, haiku-review]}
      - {level: L2, tiers: [sonnet, sonnet-review], start_for: [spike, research, architecture]}
      - {level: L3, tiers: [opus], approval: required}
select:
  - {path: ~/example-work, profile: example-work}
```

```sh
awb workers --cwd ~/example-work
awb install
```

第一条命令输出 JSON，可用来确认选中的档案和实际档位。第二条命令应用托管的代理配置和钩子。应用后新开一个会话。如果校验失败，先按提示修正字段或档位。可直接使用的服务商预设见 [Worker 服务商配置](./worker-provider-setup.md)。

## 默认值、档位与路由 {#tiers}

`version` 如有填写，必须为 `2`。`profiles` 下的档案可以设置 `defaults`、`tiers`、`ladder`、`policy` 和 `routing`，其中部分策略字段只能在基础配置里设置。

| 档位字段 | 取值和作用 |
| --- | --- |
| `model`、`harness` | 填写客户端实际使用的模型 ID，客户端填 `claude` 或 `codex`。指定 `provider` 的档位可省略 `harness`。 |
| `effort` | 客户端原生的推理强度，默认 `medium`。请选用客户端和模型支持的值。 |
| `timeout_s` | 以秒为单位的正整数上限，默认 `7200`。每次委派可按任务需要设置更短的时间。 |
| `budget_usd` | Claude 的美元预算目标，必须为有限正数。默认 `null`，AWB 不额外设置金额上限。 |
| `weekly_brake_percent` | 可选的每周配额阈值，大于 0 且不超过 100。 |
| `claude_route` | 从 Claude Code 委派到 Codex 档位时使用的模型 ID。随包提供的 Codex 档位均设为 `null`，走 `codex exec`。 |
| `opt_in` | 默认 `false`。设为 `true` 后必须显式选择该档位，不能把它放入档位阶梯。 |
| `provider`、`options` | 仅通过 T3 委派时使用。把服务商实例 ID 传给 `target.providerInstanceId`，模型传给 `target.model`，字符串或布尔值组成的选项映射传给 `target.options`。钩子检查服务商实例和模型。 |
| `access`、`isolation` | 默认 `write`，允许 `shared` 和 `worktree`。`read-only` 只允许 `shared`。委派未指定隔离方式时按 `shared` 处理。 |
| `stamp` | 可选的非空白文字，会附加到 T3 Worker 的任务说明。省略时，只读档位会加上默认的只读说明。 |

`defaults` 为各档位提供 `effort`、`timeout_s` 和 `budget_usd`，档位可分别覆盖。实际能执行哪些限制取决于客户端。用客户端的原生权限实现隔离，实际费用以服务商用量为准。

`ladder` 按顺序列出各级，每项包含唯一的 `level` 和有序的 `tiers`。同一档位只能出现一次。`start_for` 可指定哪些任务能从该级起步，`approval: required` 要求委派前取得批准。基础配置用 L1 Haiku 处理范围明确的任务，L2 Sonnet 处理技术探索、研究和架构工作，L3 Opus 需经批准。`codex` 档案在 L1 加入 Luna，在 L2 加入 Sol，Terra 需要显式选择。

`routing` 按任务类型指定有序的备选档位，供 Manager 选择，仍受档位和审批规则约束。同名档位在不同档案中的模型、路由、推理强度和访问权限必须一致。有差异就使用不同的档位名。

## 策略与上下文目标 {#policy}

| 字段 | 默认值和作用 |
| --- | --- |
| `policy.max_auto_rework` | `2`。自动返工的次数上限，取非负整数。达到上限后交回 Manager。 |
| `policy.thread_limits` | `{list_limit: 25, read_limit: 20, run_limit: 3}`。T3 会话查询的正整数上限，可逐项调低。 |
| `policy.stop_classifier` | `null` 时，Stop 钩子按问号判断。设为 `{url, model}` 后，会把助手的最终回复发送给 HTTP(S) 分类服务，请使用可信地址。请求失败或结果不明确时回退到本地判断。 |
| `policy.context.max_tokens` | `300000`。Claude Code 和 Codex 的默认上下文压缩目标。 |
| `policy.context.gateway_window` | `null`。可为 Claude Code 网关模型设置预期上下文窗口，取网关公布的值。 |
| `policy.context.codex_window` | `null`。可设置 Codex 的 `model_context_window`。 |
| `policy.context.manager_window` | `null` 时使用共享目标。设置后，用于 `policy.context.manager_models` 中的 Claude 模型，该列表默认是 `[claude-opus-5-5]`。如需给 Codex Manager 单独设置目标，在启动时传入 `-c model_auto_compact_token_limit=<tokens>`。 |
| `policy.context.worker_window` | `null`。如需设置，至少为 `100000`。只给生成的 Claude 子代理设置压缩窗口，实际窗口仍受模型原生上限约束。 |

客户端设置跨目录生效，因此上下文采用合并后的基础策略。压缩会在原会话内缩短历史记录，请求长度和实际上下文容量仍由客户端和模型限制。

### 团队策略进阶设置 {#team-policy}

`policy.manager_models`、`policy.manager_threads`、`policy.manager_model_pairs` 和 `policy.observer_threads` 控制特定范围内的 T3 能力。`policy.browser`、`policy.schedules`、`policy.one_shot_jobs` 和 `policy.one_shot_thermal_hosts` 用于团队浏览器访问、已登记的定时任务和主机操作。团队消息、提示词分流和进度记录也有各自的基础策略。启用这些功能时，请通过团队评审维护相关配置。[进阶策略参考](https://github.com/onsager-ai/agent-workbench/blob/main/skills/orchestrate-harnesses/references/configuration.md)

本机文件也可以声明结构化的 `policy.rules`，用来校验和试算规则。规则优先级和生效范围见[仓库策略](./repository-config.md)。
