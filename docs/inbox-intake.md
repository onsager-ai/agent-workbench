# Intake routing evidence

The installed base workers policy supplies the two inbox addresses. An exact environment and thread identify an inbox. The hook reads the local T3 environment and the native thread identity when it stamps a message. The outgoing `from`, `id`, and `sent` fields carry no authority. The `re` field remains the exact join to a previously delivered WB_MSG ID.

| Case | Evidence available to the hook | Recipient |
| --- | --- | --- |
| Explicit `scope=direct` | A single supported scope in the final WB_MSG footer | Chief PM |
| Owner decision or reserved action | The documented owner escalation uses `awb-escalation/v1`. The same footer kinds also represent ordinary decisions, blockers and alerts. A `re` prefix identifies a thread suffix, with no decision or approval metadata. | Chief PM |
| Spend, credentials, incidents or security | The escalation envelope carries these cases when the sender uses it. Ordinary sends supply message text and an address. The footer, native sender and recipient provide no trusted subject or authority. | Chief PM |
| Deadline under one hour | `awb escalate` validates a UTC `deadline` in the envelope. WB_MSG `eta` expresses a forecast. Ordinary sends have no deadline field. Every escalation envelope goes to the Chief PM at any deadline. | Chief PM |
| Missing, malformed or ambiguous scope, including an `ops` ask whose authority or urgency is unknown | The footer shows the sender's requested scope. The prompt triage parser protects whole kinds and has no authority, urgency or subject data. | Chief PM |
| Result with free-text body | A result kind and reply join describe the reply. They provide no evidence that the result is routine or that it can wait. | Chief PM |

Sources: [WB_MSG footer and owner decisions](../skills/orchestrate-harnesses/references/manager-sync.md), [escalation format](../skills/workbench-setup/scripts/escalate.mjs), [prompt triage](../skills/workbench-setup/scripts/prompt-triage.mjs), [send tool schema](https://github.com/pingdotgg/t3code/blob/a86e3007ef3262f30769884490bdd93f9a260cec/apps/server/src/mcp/toolkits/orchestrator/tools.ts).

Automatic batching needs trusted evidence that describes the action and whether it can wait, including for free-text results. No current send source supplies that evidence. The same rule applies if the caller already addressed the Coordinator. The hook covers native MCP sends and has no visibility into messages emitted through a CLI.

## Hook scope and configuration

The new intake behavior is disabled when base `policy.inbox_intake` is absent or `false`. An enabled setting has the form `inbox_intake: {coordinator: {environment: example-env, thread: example-coordinator}}` and requires a distinct base `policy.chief_pm` address. A profile or fragment cannot change it. The hook uses the same installed policy and write restrictions as the existing inbox rule.

At either configured address, the enabled hook denies `kind=status`, `kind=eta`, `kind=progress`, and `kind=ack` and directs the sender to the Ostrom lane record. Accepted messages use `mode=queue`. A single final WB_MSG footer can request `scope=ops` or `scope=direct`. The hook stamps valid scopes, ignores malformed or duplicate scopes, and stamps an escalation envelope with `scope=direct` while preserving its body and deadline.

## Native rewrite

T3 Code's deferred proxy is the registered `tool_call` with a tool `name` and an `arguments` object. It trims the requested name and passes the arguments object to the native tool. The hook only inspects `t3_thread_send` inside the registered wrapper. It returns the same wrapper with updated send arguments. The T3 send handler supplies the actual sender ID and forwards the chosen delivery mode. [T3 proxy implementation](https://github.com/pingdotgg/t3code/blob/a86e3007ef3262f30769884490bdd93f9a260cec/apps/server/src/mcp/McpHttpServer.ts#L1736) · [T3 send implementation](https://github.com/pingdotgg/t3code/blob/a86e3007ef3262f30769884490bdd93f9a260cec/apps/server/src/mcp/OrchestratorMcpService.ts#L3954)

| Harness | PreToolUse rewrite |
| --- | --- |
| Claude Code | `hookSpecificOutput.updatedInput` replaces the complete tool input. [Claude Code hooks](https://code.claude.com/docs/en/hooks#pretooluse-decision-control) |
| Codex | `hookSpecificOutput.updatedInput` replaces the complete MCP input with `permissionDecision: "allow"`. [Codex hooks](https://developers.openai.com/codex/hooks) · [MCP rewrite fixture](https://github.com/openai/codex/blob/main/codex-rs/core/tests/suite/hooks_mcp.rs#L1288) |
| Antigravity | `overwrite` merges at the top level of `toolCall.args`, so a deferred send replaces the complete nested `arguments` object. [Antigravity hooks](https://antigravity.google/docs/hooks) |

The AWB tests exercise the three hook payloads without sending any messages. A native acceptance check still needs to confirm matcher names and rewritten arguments on the deployed versions, then compare the delivered native sender, stamped footer identity and exact `re` against the send receipt. Check both direct and deferred sends while the destination has an open question to verify that the queue preserves it.
