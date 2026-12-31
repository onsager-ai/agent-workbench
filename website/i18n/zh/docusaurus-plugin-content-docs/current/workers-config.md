---
title: Worker 配置
description: 为 Worker 选择模型、设置档位限制，并按工作目录启用配置档案。
---

通过 `~/.awb/config.yml` 指定委派任务使用的模型，并给每个 Worker 档位设置运行限制。

## 默认档位与适用场景 {#default-tiers}

基础配置自带五个 Claude 档位，分别是 `haiku`、`haiku-review`、`sonnet`、`sonnet-review` 和 `opus`。默认启用的 `codex` 档案在此基础上加入 `luna`、`sol` 和 `terra`。

| 档位 | 模型 | 客户端 | 权限 | 适用场景 |
| --- | --- | --- | --- | --- |
| `luna` | `gpt-6-luna` | Codex | 可写 | L1，范围明确的实现任务 |
| `haiku` | `claude-haiku-5-5` | Claude Code | 可写 | L1，用 Claude Code 完成范围明确的实现任务 |
| `haiku-review` | `claude-haiku-5-5` | Claude Code | 只读 | L1，审查范围明确的小改动 |
| `sol` | `gpt-6.2-sol` | Codex | 可写 | L2，技术探索、研究或架构工作 |
| `sonnet` | `claude-sonnet-5-5` | Claude Code | 可写 | L2，用 Claude Code 做技术探索、研究或架构工作 |
| `sonnet-review` | `claude-sonnet-5-5` | Claude Code | 只读 | L2，审查复杂改动或设计方案 |
| `opus` | `claude-opus-5-5` | Claude Code | 可写 | L3，经批准后处理需要最强模型的任务 |
| `terra` | `gpt-6.1-terra` | Codex | 可写 | 显式指定的、范围明确的任务 |

以 `-review` 结尾的档位用于只读审查。Terra 需要显式选择，不在默认阶梯里。任务类型没有配置专门的路由时，默认的 `codex` 档案按以下顺序选用档位。

```yaml
ladder:
  - {level: L1, tiers: [luna, haiku, haiku-review]}
  - {level: L2, tiers: [sol, sonnet, sonnet-review], start_for: [spike, research, architecture]}
  - {level: L3, tiers: [opus], approval: required}
```

- 改动范围和要求都明确时，从 **L1** 开始。
- 限时技术探索（spike）、研究和架构工作从 **L2** 开始。可以直接从这一级起步的任务类型列在 `start_for` 中。
- 如果一次尝试或返工失败，且问题确实需要更强的模型，就升一级。从首次尝试之后开始累计自动返工次数，换档也继续累计。达到 `policy.max_auto_rework`（默认 `2`）后，把任务交回 Manager。
- 使用 **L3** 前，必须取得用户对本次任务的批准。如何在任务说明里引用批准，见 [Worker 审批规则](./policy-hooks.md#tool-checks)。

在工作目录运行 `awb workers`，即可查看实际生效的档案、档位和阶梯。要查看其他目录，运行 `awb workers --cwd PATH`。

## 配置文件与优先顺序 {#files}

用户配置保存在 `~/.awb/config.yml`。如果要换目录，把 `AWB_HOME` 设为绝对路径，AWB 就会从该目录读取 `config.yml` 和默认的 `decide.key`。相对路径会报错。显式指定 `awb --home PATH` 时，直接使用 `PATH/.awb`。安装状态和生成的 `workers.json` 仍保存在所选主目录下的 `~/.local/state/agent-workbench`。

AWB 按以下顺序合并 Worker 配置。

1. 已安装的 `orchestrate-harnesses` 技能提供默认配置。
2. 在用户文件中设置 `personal_skill: example-team`，即可选用 `~/.agents/skills/example-team`。AWB 读取该技能的 `config.yml`，再按文件名顺序读取 `config.d/` 中的 `*.yml` 片段。这些文件由团队维护者管理。
3. 用户文件里的 Worker 设置覆盖团队配置和默认配置。
4. 最后将选中的配置档案叠加到合并后的基础配置上。AWB 会解析路径并展开 `~`，按顺序选取 `select` 中第一个包含当前工作目录的 `path`。没有匹配项时使用 `profile` 指定的档案，随包默认值为 `codex`。设为 `profile: null` 即可在没有匹配项时直接使用基础配置。

用户文件支持 `defaults`、`tiers`、`ladder`、`routing`、`profiles`、`profile`、`select` 和 `policy`，也可以设置 `personal_skill` 和 [`decide`](./decide-config.md)。映射按键合并，列表整组替换。将档位设为 `null` 会删除该档位。多层配置中的 `policy.thread_limits` 取较小值。团队配置片段只能追加 `policy.schedules`、`policy.manager_threads` 和 `policy.manager_model_pairs`，同一条目不能重复声明。结构化规则按 ID 合并。[仓库限制](./repository-config.md)不会写入生成的 Worker 配置。

旧版用户文件和团队配置的处理方式见[升级指南](./upgrade-rollback.md#config-migration)。

## 为工作目录创建自定义档案 {#example}

把下面的配置加入用户目录里的 `config.yml`。将示例模型换成 Codex 客户端实际可用的完整 ID，再把路径换成你的工作目录。其他目录仍走默认配置。

```yaml
version: 3
profiles:
  example-work:
    tiers:
      example-fast:
        harness: codex
        model: example-fast-model
        effort: medium
        timeout_s: 1800
    ladder:
      # 阶梯中凡是本档案没有定义的档位，都来自内置基础配置。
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

用户文件里的 `version` 如有填写，必须为 `3`。`profiles` 下的档案可以设置 `defaults`、`tiers`、`ladder`、`policy` 和 `routing`，其中部分策略字段只能在基础配置里设置。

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

`ladder` 按顺序列出各级，每项包含唯一的 `level` 和有序的 `tiers`。同一档位只能出现一次。`start_for` 可指定哪些任务能从该级起步，`approval: required` 要求委派前取得批准。

`routing` 按任务类型指定有序的备选档位，供 Manager 选择，仍受档位和审批规则约束。同名档位在不同档案中的模型、路由、推理强度和访问权限必须一致。有差异就使用不同的档位名。

## 策略与上下文目标 {#policy}

| 字段 | 默认值和作用 |
| --- | --- |
| `policy.max_auto_rework` | `2`。自动返工的次数上限，取非负整数。达到上限后交回 Manager。 |
| `policy.thread_limits` | `{list_limit: 25, read_limit: 20, run_limit: 3}`。T3 会话查询的正整数上限，可逐项调低。 |
| `policy.stop_classifier` | 为兼容旧配置，AWB 仍会校验这个字段。原生 Stop 钩子会忽略它，不会把回复发给配置的分类服务。 |
| `policy.context.max_tokens` | `300000`。Claude Code 和 Codex 的默认上下文压缩目标。 |
| `policy.context.gateway_window` | `null`。可为 Claude Code 网关模型设置预期上下文窗口，取网关公布的值。 |
| `policy.context.codex_window` | `null`。可设置 Codex 的 `model_context_window`。 |
| `policy.context.codex_compact_tokens` | `null`。可用正整数设置 Codex 的 `model_auto_compact_token_limit`。未设置时，Codex 使用 `max_tokens`。 |
| `policy.context.manager_window` | `null` 时使用共享目标。设置后，用于 `policy.context.manager_models` 中的 Claude 模型，该列表默认是 `[claude-opus-5-5]`。如需给 Codex Manager 单独设置目标，在启动时传入 `-c model_auto_compact_token_limit=<tokens>`。 |
| `policy.context.worker_window` | `null`。如需设置，至少为 `100000`。只给生成的 Claude 子代理设置压缩窗口，实际窗口仍受模型原生上限约束。 |

客户端设置跨目录生效，因此上下文采用合并后的基础策略。压缩会在原会话内缩短历史记录，请求长度和实际上下文容量仍由客户端和模型限制。

如果手动修改了 AWB 管理的客户端上下文设置，且当前值与新策略指定的值完全一致，`awb install` 成功后会更新管理记录，并为每项设置输出一条提示，只显示设置名称。其他手动修改会导致冲突。卸载时只删除当前值仍与管理记录一致的设置。

## 进阶策略 {#team-policy}

这些设置适用于在 T3 中使用 AWB 策略钩子的团队。安装和信任要求见[钩子的适用范围](./policy-hooks.md#coverage)。

添加 `policy.rule_mode` 或 `policy.agent_policy` 前，请先[核对安装版本](#typed-rule-rollout)。

| 字段 | 作用 |
| --- | --- |
| `policy.manager_models` | 列出 Manager 经本次任务批准后可用于创建 T3 会话的完整模型 ID。默认为空列表。 |
| `policy.manager_threads`、`policy.manager_model_pairs` | 指定 Manager 可以配置的会话。模型配对只允许配置指定的 `thread` 和 `model` 组合。 |
| `policy.schedules` | 可选的 T3 调度偏好，按 `name`、`thread` 和 `schedule` 配置。可用 `task_id` 匹配已有任务的更新。钩子记录与首选调度或 `fresh_session` 设置不一致的调用，供排查时参考。 |
| `policy.browser.profiles` | 为专用浏览器档案配置 `urls`，列出其可访问的 HTTPS 地址前缀。默认未启用任何专用档案。 |
| `policy.one_shot_jobs`、`policy.one_shot_thermal_hosts` | 为符合条件的 Worker 登记可在前台执行的一次性任务，并指定执行前须通过温度检查的主机。 |
| `policy.rule_mode` | 在受信任的用户或团队基础 `config.yml` 中设置 `preview` 或 `enforce`。省略时，钩子按 `preview` 处理。 |
| `policy.agent_policy` | 在受信任的用户或团队基础 `config.yml` 中填写运维人员提供的 `agents.yml` 的绝对路径。文件必须是用户所有的普通文件，路径不得经过符号链接。在 Unix 上，所属组和其他用户都必须没有文件写权限。普通 shell 钩子只使用其中的 `rules.github-polling` 设置。默认值为 `warn`，设为 `off` 可关闭能识别的 GitHub 等待命令所触发的提醒。这项设置不授予工具、角色或工作区权限。 |

## 启用或回退类型化规则 {#typed-rule-rollout}

AWB 0.6.0 不支持 `policy.rule_mode`、`policy.agent_policy` 或类型化规则的强制执行。先运行 `awb --version` 确认已安装的版本，再用 `awb rules show configured-rule` 查询这条规则。如果查不到，就先不加这两个配置项，用当前版本的 `awb rules test --help` 查看可用的试算选项。

按当前版本的[安装和更新流程](./upgrade-rollback.md#upgrade)应用配置。安装时，AWB 会把有效的用户 `policy.rules` 保留在生成的 `workers.json` 中。已有规则默认仍处于预览模式，只有受信任的用户或团队基础配置明确指定 `enforce`，钩子才会强制执行。

1. 核对[规则来源和优先级](./repository-config.md#dry-run)。用 `awb rules test --show-origin` 指定操作、工作树和典型条件值，查看最终决定和预期效果。
2. 在受信任的用户或团队基础配置中设置 `policy.rule_mode: enforce`，再运行 `awb install` 重新编译。确认生成文件中的 `base.policy.rule_mode` 为 `enforce`，再核对[安装状态和钩子信任状态](./troubleshooting.md#status)。钩子使用编译后的模式。
3. 回退时，在当前生效的基础配置中设置 `policy.rule_mode: preview`，再运行一次 `awb install`。用户设置优先于团队的基础设置。重新编译后，核对生成文件中的模式和钩子信任状态。如需回退已升级的版本，请使用[升级回退流程](./upgrade-rollback.md#operator-upgrade)。

修改运维人员提供的 `agents.yml` 中的提醒设置后，也要重新编译。工作区钩子有独立的[检查和重新生成流程](./policy-hooks.md#declarative-guard)。
