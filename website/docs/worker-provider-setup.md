---
title: Worker provider setup
description: Use Claude Pro or Max, ChatGPT Plus or Pro, DeepSeek, or OpenRouter with the supplied Worker presets.
---

Choose a preset for your coding client and account, then confirm which models AWB will use for delegated tasks. Claude Code and Codex can run local subagents. T3 adds optional delegation across providers.

## Choose a preset {#presets}

| Account | Client setup | Example YAML |
| --- | --- | --- |
| Claude Pro or Max | Run `claude` and sign in with your Claude account. The preset selects the base Claude ladder. | [claude-pro-max.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/claude-pro-max.yml) |
| ChatGPT Plus or Pro | Run `codex` and sign in with your ChatGPT account. The preset uses Luna for bounded tasks, Sol for more involved tasks, and Terra by explicit choice. | [chatgpt-codex.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/chatgpt-codex.yml) |
| DeepSeek API | Set up Claude Code with the DeepSeek Anthropic-compatible endpoint. | [deepseek-claude-code.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/deepseek-claude-code.yml) |
| OpenRouter API | Set up Claude Code with the OpenRouter Anthropic-compatible endpoint. | [openrouter-claude-code.yml](https://github.com/onsager-ai/agent-workbench/blob/main/docs/examples/workers/openrouter-claude-code.yml) |

## Apply and verify {#apply}

1. Complete [AWB setup](./install.md) if this is your first install.
2. Open the preset's raw YAML and copy the Worker settings into your [user config.yml](./workers-config.md#files). Use `version: 3` in the user file and merge the preset by key to keep any existing settings you need.
3. Run the commands below. Check the profile and model IDs in the output. Start a new coding session and [try a small delegation](./first-delegated-task.md) to verify the provider accepts the route.

```sh
awb install
awb workers
```

## DeepSeek API in Claude Code {#deepseek}

Load `DEEPSEEK_API_KEY` from your key store into the launch shell. The command below configures the parent Claude Code session. The preset uses `deepseek-v4-flash` for the `fast` Worker and `deepseek-v4-pro` for the `standard` Worker.

```sh
ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic \
ANTHROPIC_AUTH_TOKEN="$DEEPSEEK_API_KEY" \
ANTHROPIC_API_KEY= \
ANTHROPIC_MODEL=deepseek-v4-pro \
claude
```

A global `CLAUDE_CODE_SUBAGENT_MODEL` can override the Worker routes. Clear it from your Claude configuration and launch environment if you want the preset to select each Worker model. [DeepSeek's Claude Code setup](https://github.com/deepseek-ai/awesome-deepseek-agent/blob/9546b8f5c3ed668ec12fce083e32c5b16f1523cb/docs/claude_code.md#configuring-claude-code)

## OpenRouter API in Claude Code {#openrouter}

Load `OPENROUTER_API_KEY` from your key store into the launch shell. Claude Code's settings file does not expand this shell variable. Clear any global `CLAUDE_CODE_SUBAGENT_MODEL` override to use the preset's routes.

```sh
ANTHROPIC_BASE_URL=https://openrouter.ai/api \
ANTHROPIC_AUTH_TOKEN="$OPENROUTER_API_KEY" \
ANTHROPIC_API_KEY= \
CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1 \
CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096 \
claude --model deepseek/deepseek-v4.1-flash-1017
```

The launch command selects the parent model and sets Claude Code's output limit to 4,096 tokens. The preset routes both Worker tiers to `deepseek/deepseek-v4.1-flash-1017`. For actual spend limits, use provider-side controls. Claude Code's budget limit uses its own estimated prices, which can differ from the bill for a gateway model. [OpenRouter's Claude Code integration guide](https://github.com/OpenRouterTeam/docs/blob/69b5162a877679de7a78a5f70cdcc09166ec5018/cookbook/coding-agents/claude-code-integration.mdx#L71-L110)
