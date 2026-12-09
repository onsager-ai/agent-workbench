# Set up Workers with one plan

Choose a preset for the coding tool and account you use. Claude Code and Codex run their own local subagents. T3 is optional and adds Worker delegation across providers.

## Choose a preset

- [OpenRouter with Claude Code](examples/workers/openrouter-claude-code.yml) routes Claude Code and its Workers through OpenRouter. Use an OpenRouter API account and configure Claude Code as shown below.
- [Claude Pro or Max](examples/workers/claude-pro-max.yml) uses Claude Code’s native Claude Worker tiers. Run `claude` and sign in with your Claude account.
- [ChatGPT Plus or Pro](examples/workers/chatgpt-codex.yml) uses Luna and Sol in Codex, with Terra available when you opt in. Run `codex` and sign in with your ChatGPT account.
- [DeepSeek API with Claude Code](examples/workers/deepseek-claude-code.yml) routes Workers to DeepSeek. Use a DeepSeek API account and configure Claude Code as shown below.

## Apply your preset

Run `npx @onsager/awb setup` if you’re setting up AWB for the first time. Open the preset you chose and save its raw YAML as `~/.config/agent-workbench/workers.yml`. If `XDG_CONFIG_HOME` is set to an absolute path, use `$XDG_CONFIG_HOME/agent-workbench/workers.yml`. If you already have a `workers.yml`, save a copy before replacing it.

```sh
npx @onsager/awb install
npx @onsager/awb workers
```

The first command applies the settings. The second shows the selected profile and its models. Start a new coding session to pick up the changes.

## Use OpenRouter with Claude Code

OpenRouter's [Claude Code integration guide, pinned to source commit `69b5162`](https://github.com/OpenRouterTeam/docs/blob/69b5162a877679de7a78a5f70cdcc09166ec5018/cookbook/coding-agents/claude-code-integration.mdx#L71-L110) documents the endpoint and bearer-token setup. Load `OPENROUTER_API_KEY` from a local key store into the shell that launches Claude Code; Claude Code's `settings.json` does not expand `$OPENROUTER_API_KEY`.

```sh
ANTHROPIC_BASE_URL=https://openrouter.ai/api \
ANTHROPIC_AUTH_TOKEN="$OPENROUTER_API_KEY" \
ANTHROPIC_API_KEY= \
CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1 \
CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096 \
claude --model deepseek/deepseek-v4.1-flash-1017
```

The launch command selects the same model for Claude Code's parent session and its generated Workers. `--model` accepts the model ID; Claude Code documents [`CLAUDE_CODE_MAX_OUTPUT_TOKENS`](https://code.claude.com/docs/en/model-config#environment-variables) as the output token limit. The preset routes both L1 fast and L2 standard to `deepseek/deepseek-v4.1-flash-1017`. No immutable vendor record for this exact catalog entry was found during this update; see the live [OpenRouter model page](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017) for availability, capabilities, and listed pricing. OpenRouter catalog pricing varies; the listed endpoint range observed for Run #3c was $0.0046 to $0.0826. Claude Code may apply fallback pricing when it does not recognize a model ID, so `--max-budget-usd` can stop at a misleading estimate and is not a reliable provider-spend cap. For example, Run #3c estimated $0.6307 at the CLI versus $0.0046 at listed catalog rates, about 137× on that comparison. This is not a universal multiplier or an invoice; the invoice was unavailable and listed prices vary.

Run #3c used Claude Code 2.1.339 through an Anthropic-compatible forwarding proxy, with the same requested model in the Manager and both generated tiers. The Manager and L1 fast Workers exercised live; L2 standard was not exercised. A Worker produced 6/6 passing tests. The largest observed output was 3,766 tokens with the 4,096 setting; the raw request cap was not independently observed. This existing run evidence does not guarantee provider behavior or billing.

A global `CLAUDE_CODE_SUBAGENT_MODEL` can override generated agent models, so clear it when you want AWB's `fast`/`standard` routing to apply.

## Use DeepSeek API in Claude Code

Set `ANTHROPIC_BASE_URL` to `https://api.deepseek.com/anthropic`, supply your DeepSeek API key through `ANTHROPIC_AUTH_TOKEN`, and set `ANTHROPIC_MODEL` to `deepseek-v4-pro` when launching Claude Code. A global `CLAUDE_CODE_SUBAGENT_MODEL` setting can override the Worker models in the preset. Clear it for this setup. Keep the key in your local secret store or launch environment. [DeepSeek’s Claude Code guide](https://github.com/deepseek-ai/awesome-deepseek-agent/blob/9546b8f5c3ed668ec12fce083e32c5b16f1523cb/docs/claude_code.md#configuring-claude-code)

The preset tests exercise local configuration and generated agent routing only; they do not verify provider sign-in or live inference. Actual model calls through OpenRouter incur usage charges.
