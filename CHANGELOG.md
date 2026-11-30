# Changelog

## 0.2.56

- Add read-only Claude reviewer profiles with explicit read-tool and curated read-only MCP allowlists, shared-only native `Agent` isolation, and cross-profile `access` conflict detection.
- Add the single-scope Manager read-only `codex exec -s read-only` fast path with required feature disables, allowlist-only `-c` overrides, and preserved five-call counting; update reviewer sandbox guidance.
- Preserve Antigravity read-only Worker `run_command` hook behavior. Native read-only isolation for T3 `delegate_task` is tracked in [pingdotgg/t3code#46115](https://github.com/pingdotgg/t3code/issues/46115).
