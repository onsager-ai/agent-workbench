---
title: Worker 服务商配置
description: 用现成的 Worker 预设接入 Claude Pro 或 Max、ChatGPT Plus 或 Pro、DeepSeek 和 OpenRouter。
---

按编码客户端和账号选择预设，确认任务委派时使用哪些模型。Claude Code 和 Codex 都能运行本地子代理。需要跨服务商委派时，可以使用 T3。

## 选择预设 {#presets}

| 账号 | 客户端配置 | YAML 示例 |
| --- | --- | --- |
| Claude Pro 或 Max | 运行 `claude` 并登录 Claude 账号。预设使用基础 Claude 档位。 | [claude-pro-max.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/claude-pro-max.yml) |
| ChatGPT Plus 或 Pro | 运行 `codex` 并登录 ChatGPT 账号。预设用 Luna 处理范围明确的任务，用 Sol 处理更复杂的任务。Terra 需要显式选择。 | [chatgpt-codex.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/chatgpt-codex.yml) |
| DeepSeek API | 在 Claude Code 中配置 DeepSeek 的 Anthropic 兼容接口。 | [deepseek-claude-code.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/deepseek-claude-code.yml) |
| OpenRouter API | 在 Claude Code 中配置 OpenRouter 的 Anthropic 兼容接口。 | [openrouter-claude-code.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/openrouter-claude-code.yml) |

## 应用并验证 {#apply}

1. 首次使用请先[安装 AWB](./install.md)。
2. 打开预设的原始 YAML，把 Worker 设置复制到[用户 config.yml](./workers-config.md#files)。用户文件使用 `version: 3`，按键合并预设，保留还需要的设置。
3. 运行下面的命令，核对输出中的档案名和模型 ID。新开一个编码会话，[委派一个小任务](./first-delegated-task.md)，确认实际调用成功。

```sh
awb install
awb workers
```

## 在 Claude Code 中使用 DeepSeek API {#deepseek}

从你使用的密钥管理工具将 `DEEPSEEK_API_KEY` 加载到启动 Claude Code 的 shell。以下命令配置主会话。预设中的 `fast` Worker 使用 `deepseek-v4-flash`，`standard` Worker 使用 `deepseek-v4-pro`。

```sh
ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic \
ANTHROPIC_AUTH_TOKEN="$DEEPSEEK_API_KEY" \
ANTHROPIC_API_KEY= \
ANTHROPIC_MODEL=deepseek-v4-pro \
claude
```

全局 `CLAUDE_CODE_SUBAGENT_MODEL` 会覆盖 Worker 的模型路由。要按档位使用预设中的模型，请清除 Claude 配置及启动环境中这个变量的设置。[DeepSeek 的 Claude Code 配置文档](https://github.com/deepseek-ai/awesome-deepseek-agent/blob/9546b8f5c3ed668ec12fce083e32c5b16f1523cb/docs/claude_code.md#configuring-claude-code)

## 在 Claude Code 中使用 OpenRouter API {#openrouter}

从密钥管理工具将 `OPENROUTER_API_KEY` 加载到启动 shell。Claude Code 的配置文件不会展开这个 shell 变量。要使用预设中的 Worker 路由，请清除全局 `CLAUDE_CODE_SUBAGENT_MODEL` 设置。

```sh
ANTHROPIC_BASE_URL=https://openrouter.ai/api \
ANTHROPIC_AUTH_TOKEN="$OPENROUTER_API_KEY" \
ANTHROPIC_API_KEY= \
CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1 \
CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096 \
claude --model deepseek/deepseek-v4.1-flash-1017
```

这条命令指定主会话模型，并把 Claude Code 的输出上限设为 4,096 token。预设中的两个档位都使用 `deepseek/deepseek-v4.1-flash-1017`。如需限制实际支出，请在服务商侧设置额度。Claude Code 用自身估算价格计算预算，网关的实际账单可能不同。[OpenRouter 的 Claude Code 集成指南](https://github.com/OpenRouterTeam/docs/blob/69b5162a877679de7a78a5f70cdcc09166ec5018/cookbook/coding-agents/claude-code-integration.mdx#L71-L110)
