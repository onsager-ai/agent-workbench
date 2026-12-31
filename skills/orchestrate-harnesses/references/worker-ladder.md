# Worker ladder

## Choose a tier

Use `agent-workbench workers --cwd PATH` for the active profile. Choose the level that fits the job:

| Level | Use for |
| --- | --- |
| L1 | Bounded work where a fast, lower-cost model can deliver the evidence. |
| L2 | Research, spikes, architecture, and tasks that need broader reasoning. |
| L3 | Work that needs the strongest available tier and has user approval. |

Use the configured choices for prose drafting and rewriting as for other work. A Manager can write directly or assign a suitable Worker for the audience and brief. Honor an explicit user preference for model or method and report an unavailable required route. Do not substitute an unapproved route. Follow the same approval and opt-in rules for a requested model.

The shipped `codex` profile adds Luna to L1 and Sol to L2. Terra is opt-in for explicit bounded assignments outside the ladder. The maintainer's evaluation history is in [evaluation notes](../../../docs/notes.md).

For read-only Claude work, select the generated `haiku-review` or `sonnet-review` agent with shared isolation. Its tools are `Read`, `Grep`, `Glob`, and an exact list of T3 read-only tools. For Codex review or research, use a supported native read-only route or the authorized [`codex exec -s read-only`](codex-workers.md) procedure with pre-fetched refs or a PR diff. Antigravity read-only Workers keep `run_command` under the opted-in hook. It checks recognized edits, redirections, shell syntax, and state-changing commands on covered calls. A read-only stamp or shared checkout alone provides no sandbox. [pingdotgg/t3code#46442](https://github.com/pingdotgg/t3code/discussions/46442)

Use `routing` from the effective configuration for job kinds it lists. Otherwise, start at the first level or at a level whose `start_for` lists the job kind, and try eligible tiers in configuration order. Move to the next tier only with a recorded reason, such as unavailable route, exhausted quota, or failed attempt. Escalation starts at the next level's first tier.

Ask the user before dispatching to L3 or any level with `approval: required`. Give evidence for escalation and continue below that level or hand back until approved. Approval covers that task only. Put `L3 approval: <link to the approval>` in the brief on every route that needs it. Covered checks can deny a missing or invalid reference. The Manager verifies the underlying authority before dispatch. Use `opt_in` tiers only on explicit user choice for a bounded assignment. Other tiers outside the active ladder need user approval.

A configured route does not establish tool access. Verify that the required tool works before depending on that route. Use effective model and effort values and preserve the configured provider for that tier. Generated Claude subagents use the model and effort in their definitions. Select them by tier name and leave those settings to the definition. If the desired setting is unavailable there, use only an authorized route that offers it. See [configuration](configuration.md#native-controls) for what can be verified.

When `magpie` is installed, check quota using [Magpie guidance](magpie.md). A fresh reading at or above the tier's weekly brake blocks that tier. Unknown or stale readings need an explicit bounded Manager exception. Never read credentials to obtain usage. Quota informs a recorded Manager choice; it never substitutes tiers automatically.

Follow the [Manager retry and continuation rules](manager.md#worker-lifecycle) and the configured rework limit across tiers.

Review briefs supply the exact head SHA for the [Worker's verdict](worker.md#report-checklist).

## Shape and run assignments

Give the Worker a [bounded brief](manager.md#brief-checklist) and size the timeout to the task within the configured ceiling. For a spike, request what fits and ask for unresolved checks in the report. Use an early WIP commit or push when authorized and needed to protect partial work. Batch CI fixes per round.

Prefer native subagents for same-harness work when they meet the task's permission and capability needs. Use a cross-harness route when authorized and it brings a concrete capability or cost benefit. Preserve the effective provider and tier. Use a monetary cap only when configured. Follow the user's requested route and the harness's dispatch rules.

For T3 `delegate_task`, call `orchestrator_capabilities` before the first delegation in the thread. Use the advertised provider, model, and `target.options`. Set `target.environmentId` for a linked machine and `isolation: "worktree"` for an authorized separate checkout. Follow the delegate's `next` and cancel unneeded delegates with `task_cancel`. A tier with `provider` uses `delegate_task`. A Claude Manager with a configured Codex tier lacking `claude_route` uses the [CLI procedure](codex-workers.md) only when the current instructions authorize that route.

Select model and effort using the actual tool schema. Native Codex `spawn_agent` uses `reasoning_effort` where exposed. T3 uses the provider's advertised options, such as `target.options.reasoningEffort` for native Codex and `effort` on some Claude gateway routes. A matching hook can supply an omitted value or report an advisory when a preference differs. Verify executed settings through native metadata when they matter. Report any unsupported or unverified setting.
