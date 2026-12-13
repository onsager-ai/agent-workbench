# Post-v0.3 harness adapter plan

Owner decision 3097 approved the revised adapter order on December 8, 2026, with GitHub Copilot CLI first. It kept the one-plan setup milestone from decision 3073. The work starts after [v0.3.0](https://github.com/onsager-ai/agent-workbench/releases/tag/v0.3.0). Decision 3097 assigns no release version to the adapters.

## Contract Delta

On December 13, 2026, decision 3949 (“Let others go first”) amended decision 3097 by replacing Copilot-first live verification with the sequence below. OpenCode v2, Grok Build 2.0 Worker, Qwen Code, and DeepSeek Harness Worker now go before GitHub Copilot CLI, which requires the owner's January 2, 2027 login before live verification. The full v0.5 release target remains December 16, 2026, independent of this adapter sequence.

If OpenCode v2 live verification slips, Grok Build 2.0 Worker preparation may proceed in parallel. Live verification must follow the approved sequence below. Score the Grok adapter merge against its original December 15, 2026, 16:00 UTC forecast and record any miss.

## One-plan setups

Ship three tested `workers.yml` presets and a one-page setup guide immediately after v0.3.0. Explain that T3 is optional for local Claude Code and Codex.

- Claude Pro/Max uses the native Claude tiers with `profile: null`.
- ChatGPT Plus/Pro uses Codex only, with Luna, Sol, opt-in Terra, and no L3 tier.
- DeepSeek API uses Claude Code at `https://api.deepseek.com/anthropic`, with `deepseek-v4-flash` at L1, `deepseek-v4-pro` at L2, and no L3 tier. Decision 3108 confirmed the vendor's model ID for the approved L1 tier.

Decision 3138 added an OpenRouter preset for Claude Code's Anthropic-compatible path and put it first in the guide, with the direct DeepSeek preset still available. It called for a low-cost L1 model, a stronger L2 model, pinned vendor sources for the model IDs, and routing test coverage like the other presets. Review 3191 accepted the follow-up using the same Flash model for both tiers. The end-to-end run verified L1 delegation through a forwarding proxy, and hosted tests verified the generated L2 configuration. The merged guide is the prerequisite for the one-plan article. [Setup guide](../worker-provider-setup.md) · [Original presets](https://github.com/onsager-ai/agent-workbench/pull/359) · [OpenRouter preset](https://github.com/onsager-ai/agent-workbench/pull/364) · [OpenRouter run evidence](https://github.com/onsager-ai/agent-workbench/pull/368)

## Adapter sequence and acceptance

Give each adapter its own pull request, an Opus review, and an independent Duhem acceptance pass. Record each result and its forecast in the weekly plan after v0.3.0 ships.

1. **OpenCode v2.** Use a TypeScript plugin bridge for `execute.before` and `execute.after` that invokes `policy-hook.mjs`. Verify that reviewers cannot write before claiming read-only review. Scope the adapter to v2. [Issue #220](https://github.com/onsager-ai/agent-workbench/issues/220)
2. **Grok Build 2.0 Worker.** Verify one hook path and use it for the adapter. The approved choices are the CLI with `failClosed: true` or the T3 SDK with user or managed hooks. Restricted SDK runs drop project hooks.
3. **Qwen Code.** Verify JSON shell hooks, the Linux read-only sandbox, and headless Workers using API keys. Document the API-key requirement for automated Workers.
4. **DeepSeek Harness Worker.** Verify whether enabled hook bridges fail closed. Strict policy support depends on a fail-closed result. Any adapter release also requires an Opus review and Duhem acceptance pass.
5. **GitHub Copilot CLI.** Run live verification only after the owner logs in on January 2, 2027. Limit v1 to the local CLI. Verify skills under `~/.agents/skills/`, `.github/hooks` with Claude-compatible `preToolUse` and `permissionDecision`, and the local sandbox. Account explicitly for hook timeouts falling through to native permissions. The opt-in preview merged with live CLI verification pending. [Preview and approval receipt](https://github.com/onsager-ai/agent-workbench/pull/367#pullrequestreview-6255216881)

Kimi Code CLI and Pi are reserves. Kiro stays on watch. Standalone Antigravity CLI role resolution waits for demand outside T3.

## December 14 weekly forecasts

The December 14 Ostrom weekly plan recorded these uncalibrated estimates on December 8, under the original sequence in decision 3097. It gave no dates for OpenCode v2 or Copilot CLI live verification. Follow the amended sequence above and score each originally dated deliverable against its own original date and time below. Each time is UTC and remains a conditional forecast. Acceptance depends on the evidence above.

| Forecast | Deliverable |
| --- | --- |
| December 15, 2026, 16:00 | Merge the Grok Build Worker adapter after one hook path is verified and both reviews pass. |
| December 17, 2026, 16:00 | Merge the Qwen Code adapter after sandbox, hooks, headless authentication, and both reviews pass. |
| December 18, 2026, 16:00 | Verify whether DeepSeek Harness hook enforcement fails closed. |

### New uncalibrated live verification forecasts

| Forecast (UTC) | Deliverable |
| --- | --- |
| December 14, 2026, 16:00 | Run OpenCode v2 live verification. |
| January 3, 2027, 16:00 | Run GitHub Copilot CLI live verification, conditional on the owner's January 2, 2027 login. |
