# Set up Workers with one plan

Choose a preset for the coding tool and account you use. Claude Code and Codex run their own local subagents. T3 is optional and adds Worker delegation across providers.

## Choose a preset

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

## Use DeepSeek in Claude Code

Set `ANTHROPIC_BASE_URL` to `https://api.deepseek.com/anthropic`, supply your DeepSeek API key through `ANTHROPIC_AUTH_TOKEN`, and set `ANTHROPIC_MODEL` to `deepseek-v4-pro` when launching Claude Code. A global `CLAUDE_CODE_SUBAGENT_MODEL` setting can override the Worker models in the preset. Clear it for this setup. Keep the key in your local secret store or launch environment. [DeepSeek’s Claude Code guide](https://github.com/deepseek-ai/awesome-deepseek-agent/blob/9546b8f5c3ed668ec12fce083e32c5b16f1523cb/docs/claude_code.md#configuring-claude-code)

AWB v0.3.0 resolved all three presets in fresh home directories and generated the expected Claude agent files. Provider sign-in and live model calls remain unverified.
