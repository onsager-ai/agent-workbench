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

Configure Claude Code's environment with `ANTHROPIC_BASE_URL=https://openrouter.ai/api`, `OPENROUTER_API_KEY=<your-key>`, `ANTHROPIC_AUTH_TOKEN=$OPENROUTER_API_KEY`, and `ANTHROPIC_API_KEY=` (empty). Keep the key in your OS secret store or inject it into the launch environment; do not put a real key in a committed settings file or this preset. OpenRouter's guide explains the bearer-token setting and why `ANTHROPIC_API_KEY` must be empty. It also recommends enabling `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` to browse available models in Claude Code.

The environment configures Claude Code's parent session and its connection to OpenRouter. Choose the parent model in Claude Code's `/model` picker, or set its class with a Claude Code model variable such as `ANTHROPIC_DEFAULT_SONNET_MODEL` or `ANTHROPIC_DEFAULT_OPUS_MODEL`. The preset independently configures generated Worker agents: `fast` uses `deepseek/deepseek-v4-flash` for L1 and `standard` uses `deepseek/deepseek-v4-pro` for L2. A global `CLAUDE_CODE_SUBAGENT_MODEL` can override generated agent models, so clear it when you want AWB's `fast`/`standard` routing to apply.

OpenRouter's live catalog lists tool support for both IDs. At retrieval, Flash cost $0.09 per million input tokens and $0.18 per million output tokens; Pro cost $0.66262 per million input tokens and $1.5722 per million output tokens. Those facts were checked on 2026-12-08 UTC. The Claude Code guide publishes `lastModified` `2026-12-04T09:34:58.492Z` and deployment ID `6a349898c5627d470e2c2ff7`, but no immutable source commit. The authoritative live sources are [OpenRouter's Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration), [Flash model page](https://openrouter.ai/deepseek/deepseek-v4-flash), [Pro model page](https://openrouter.ai/deepseek/deepseek-v4-pro), and [OpenRouter model catalog API](https://openrouter.ai/api/v1/models). SHA-256 receipts for the raw official responses retrieved during verification: Claude Code guide HTML `4ad896d838e4fa929abab0399c7a7fae2d48a2610a5a0695284d3c358196b09e` (471226 bytes); model catalog JSON `7e40ce6d015015bd133f8c5ed2d69842384b26400dd1b2a738b2b5e74b0c0598` (942344 bytes). These receipts identify the checked live responses; they are not vendor-published revisions.

## Use DeepSeek API in Claude Code

Set `ANTHROPIC_BASE_URL` to `https://api.deepseek.com/anthropic`, supply your DeepSeek API key through `ANTHROPIC_AUTH_TOKEN`, and set `ANTHROPIC_MODEL` to `deepseek-v4-pro` when launching Claude Code. A global `CLAUDE_CODE_SUBAGENT_MODEL` setting can override the Worker models in the preset. Clear it for this setup. Keep the key in your local secret store or launch environment. [DeepSeek’s Claude Code guide](https://github.com/deepseek-ai/awesome-deepseek-agent/blob/9546b8f5c3ed668ec12fce083e32c5b16f1523cb/docs/claude_code.md#configuring-claude-code)

The preset tests resolve configuration and generated agent model routing without credentials. They do not verify provider sign-in or live inference. OpenRouter routing and model calls remain unverified; this setup makes no paid or API-key-authenticated calls.
