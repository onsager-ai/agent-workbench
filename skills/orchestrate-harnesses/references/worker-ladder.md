# Worker ladder

## Choose a tier

Choose a level by the work it handles:

| Level | Use for | Default Claude mapping |
| --- | --- | --- |
| L1 | Bounded work; use a small, fast, low-cost model. | luna / gpt-6-luna / medium; haiku and haiku-review / claude-haiku-5-5 / medium |
| L2 | Research, spikes, and architecture; use a capable general model. | sol / gpt-6.2-sol / medium; sonnet and sonnet-review / claude-sonnet-5-5 / medium |
| L3 | Work that needs the strongest model; user approval is required. | opus / claude-opus-5-5 / medium |

Haiku, Sonnet, and Opus are Anthropic's small, mid-size, and largest Claude models. The Codex tiers are the default Worker choice, with haiku and sonnet as fallbacks. Map any models from a gateway or another harness to levels in `workers.yml`.

Always use the resolved ladder from effective configuration. If `routing` does not list the job kind, start at the first level for bounded work. A task kind listed in `start_for` may start at that level; record why. By default, research, spikes, and architecture recommendations start at L2, or can split into narrow L1 probes with L2 synthesis. Give each spike a timebox, typically 20–30 minutes, and accept a partial report with unresolved checks. When a named output such as `FINDINGS.md` is in the brief, it is authorized output. Escalate one level at a time based on actual complexity, defects, or failed attempts. Choose the next level rather than raising effort when more reasoning is needed.

Reader-facing prose drafting and rewriting (including novels, blogs, and other copy) must be done by Neon. This is a Manager policy, not automatic dispatch: an existing Neon Manager can write it; another Manager may assign it only to a verified available, authorized native Neon Worker. If no such Worker is available, report the capability gap rather than treating a prompt or model name as a route. Mechanical builds, layout, checks, and fact-checking stay on the existing L1/L2 ladder.

The `codex` profile adds Luna to the front of L1 and Sol to the front of L2. Terra is opt-in outside that ladder for explicit bounded assignments. The maintainer's evaluation history is in [evaluation notes](../../../docs/notes.md).

For read-only Claude work, select the generated `haiku-review` or `sonnet-review` agent with shared isolation. Its tools are `Read`, `Grep`, `Glob`, and an exact list of T3 read-only tools. For Codex review or research, select Luna or Sol and use [`codex exec -s read-only`](codex-workers.md) with pre-fetched refs or a PR diff. Antigravity read-only Workers keep their hook-checked `run_command` until T3 supports native read-only delegation. [pingdotgg/t3code#46442](https://github.com/pingdotgg/t3code/discussions/46442)

Use `routing` from the effective configuration for job kinds it lists. Otherwise, try tiers in listed order within each level. Move to the next tier only with a recorded reason, such as unavailable route, exhausted quota, or failed attempt. Escalation starts at the next level's first tier. Ask the user before dispatching a tier in a level with `approval: required`, give evidence for escalation, and continue below that level or hand back until approved. Approval covers that task only. When dispatching an approved tier, whether with `Agent`/`Task`, Codex `spawn_agent` or T3 `delegate_task`, put a line `L3 approval: <link to the approval>` in the brief. The policy hook denies the dispatch without it, because full-access sessions accept permission prompts without showing them. A tier outside the active ladder and not marked `opt_in` needs user approval. In the codex profile, Terra needs an explicit bounded assignment.

A configured route is not proof of a working tool loop: verify a tool call first. Use effective model and effort values; an unavailable native model needs an explicit routing decision. Choosing a route never changes the tier. In Claude Code, Codex subagents are generated only when an override supplies their gateway routes. If a Manager delegates a Codex tier, it must retain that tier's provider, model, and effort. Do not choose a Claude tier because the dispatch mechanism is uncertain, a worktree is prepared, or Claude tiers are familiar.

Select a Worker model on every dispatch. Use an installed Claude named tier whose fixed `model` matches the active profile, or pass the model explicitly to a built-in Agent/Task type, Codex `spawn_agent`, or T3 `delegate_task`. A resolved model outside the ladder needs the existing `L3 approval: <link to the approval>` line. Provider eligibility and Antigravity's configured-tier requirement also apply. Use the configured model or gateway route ID from the active profile. The hook checks calls it receives. Native role overrides, server-side aliases, and tools or shells outside its hook coverage still need runtime evidence of the model.

When `magpie` is installed, check quota using [Magpie guidance](magpie.md). A fresh reading at or above the tier's weekly brake blocks that tier. Unknown or stale readings need an explicit bounded Manager exception. Never read credentials to obtain usage. Quota informs a recorded Manager choice; it never substitutes tiers automatically.

Apply `policy.max_auto_rework` across tiers after the initial attempt. Reaching the limit is a stuck trigger. Do not reset the count or run endless cheap retries. These are Manager decisions applied through native tools, not controller checks.

For each true retry, recovery, or superseding dispatch, including after escalation, increment `attempt_n` and rotate `attempt_id`. Keep both for the first in-context early-stop continuation and verify the current native run. Review briefs supply the exact head SHA for the [Worker's verdict](worker.md#report-checklist). See the [dispatch and hand-back contract](manager.md#worker-dispatch-and-hand-back-contract).

## Shape and run assignments

Shape implementation briefs so partial progress counts. Name a concrete first step, such as schema and loader before runtime. Ask for as much of the item list as fits the timebox and require a report on the rest. Require an early WIP commit or push when delivery is authorized. Batch CI fixes per round instead of pushing one fix per run.

A same-harness native Worker needs no justification beyond its brief. A cross-harness Worker is an explicit Manager choice for a concrete capability or cost reason. Record why, what the attempt resolves, and its configured timeout; mention a monetary cap only when configured. Compare effective provider prices instead of assuming cost from the harness. No automatic provider fallback, tier change, or retry.

When T3 Code tools are available, use `delegate_task` for cross-harness or other-machine Workers. Call `orchestrator_capabilities` once per thread before first delegation; put settings in `target.options`, `target.environmentId` for another machine, and `isolation: "worktree"` for a separate checkout. Follow the delegate's `next` rather than polling `task_status` or sleeping. Cancel unneeded delegates with `task_cancel`. Use native subagents for same-provider Workers unless the tier sets `provider`, which requires `delegate_task`. Only create top-level threads when the user asks. For a Claude Manager, use the [Codex Worker procedure](codex-workers.md) for Codex tiers without a `claude_route`.

For a Codex Manager, choose the native subagent tool for writable work when it can select the required model. Use the sandboxed CLI procedure for read-only review or research.

Sol uses the active tier's effort, normally `medium`. For native Codex `spawn_agent`, set `reasoning_effort` and select Sol explicitly where the tool permits a model override. For T3 targeting native Codex, select the Codex provider and set `target.options.reasoningEffort`, or use `{id: "reasoningEffort", value: "medium"}` in the options list. Both paths accept an explicit higher effort. The hook fills the omitted value when it can rewrite the call and rejects an explicit value below the configured minimum. From Antigravity, pass the T3 effort explicitly.

Claude Code's generated `sol` subagent takes its effort from frontmatter. If the Agent tool lacks a per-dispatch effort control and the task calls for higher effort, use an authorized Codex dispatch path. For a T3 Claude gateway route, check `orchestrator_capabilities` and pass the gateway's advertised option. The `claudeAgent` provider uses `effort` for its `codex/gpt-6.2-sol` entry.
