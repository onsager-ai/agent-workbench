# Typed MCP tools for AWB commands

Pilot one typed write, `ostrom_checkpoint_add`, in a managed Claude Code
session. Keep the CLI and its hook rules. A denial-log audit on one host found
that shell parsing accounted for most false denials. The checkpoint rule
recorded 820 denials, and about 45% of the sampled checkpoint denials were false.
Quoted checkpoint summaries, read-only `gh api` calls and words like `sleep`
in heredocs or search text were examples. The pilot removes shell parsing for
checkpoint writes. GitHub and general shell rules still need their own fixes.
PR #411 addresses some GET and help cases and adds denial correlation fields.
[PR #411](https://github.com/onsager-ai/agent-workbench/pull/411)

## Candidates

| Command | Current rule and effect | Parsing problem and proposed input |
| --- | --- | --- |
| `ostrom checkpoint add/list/show` | `ostrom-checkpoint` requires a standalone literal command from a Manager in the current turn. A qualifying add appends a checkpoint and is exempt from the work-call count. The hook recognizes list and show as reads and ordinarily counts them. | POSIX already accepts some quoted punctuation, but the literal grammar varies by field and shell, and JSON evidence is awkward. Pilot `ostrom_checkpoint_add` with required `kind` (one of `status`, `shipped`, `eta`, `blocked`, `ack`) and `summary` (string), plus optional `ownerLine` and `refId` (strings) and `evidence` (JSON object). Derive the caller and its checkpoint destination from trusted context. Defer reads until there is evidence they need a tool and Ostrom confirms which read commands it supports. [Grammar](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2303-L2347) · [Gate](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2750-L2784) · [Count](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2995-L3016) · [Ostrom input](https://github.com/onsager-ai/ostrom/blob/381da802c1a0822ff028b2eccf6a2792ecd2d5bb/src/platform/cli.ts#L396-L431) · [Kinds](https://github.com/onsager-ai/ostrom/blob/381da802c1a0822ff028b2eccf6a2792ecd2d5bb/src/platform/types.ts#L20) |
| `awb share put/get` | `manager-share-path` accepts canonical standalone POSIX transfers. Put uploads a readable regular file and blocks the credential file. Get writes to a vacant path in the share directory and protects policy state. Workers with write access use staging. Read-only Workers can do neither. | Literal path rules reject some safe shell spellings, and ordinary data resembling a transfer can trigger a denial. Optional `share_put` would take `path` (string) and `share_get` would take `source` (ID or supported URL string) and optional `destination` (string). Preserve the path checks at execution and the CLI file and transfer safeguards. [Path checks](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2189-L2282) · [Dispatch](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2785-L2809) · [Share reference](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/docs/reference.md#L566-L585) |
| `awb escalate` | Formats an escalation without sending it. The standalone JSON form has a Manager exception even at the work-call limit. The CLI rejects legacy `--send`, which the shell hook still treats as a write for older installations. Delivery goes through the separately checked T3 send tool. | Quoting a free-text summary or reason can miss the narrow exception. Optional `escalate_format` would take `kind` (decision, blocker or alert), `summary` (string), optional `options` (string array), `deadline` and `replyTo` (strings), and a typed routing choice with a reason for explicit failover. Resolve sender and configured routing locally. Keep sending under its existing policy. [Formatter](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/scripts/escalate.mjs#L9-L29) · [Legacy detection](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2154-L2186) · [Exception](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2391-L2392) · [Send policy](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/references/manager-sync.md#L108-L116) |
| `awb decide` | No dedicated hook rule or Codex Manager shell exception. The command reads JSON from stdin and sends the supplied content to a configured model endpoint with a local credential. The network call can incur cost and disclose input. | Shell-fed JSON adds quoting and redirection to the generic shell checks. Optional `decide_evaluate` would take `items` (array of objects with string `state` and `question`, plus optional string-array `options`). Keep endpoint, model and key in local configuration. Agree on outbound-call authorization before exposing it. [Input](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/scripts/decide.mjs#L7-L22) · [Provider call](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/scripts/decide.mjs#L66-L85) · [Shell gate](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2841-L2860) |
| Other policy-sensitive commands | Ostrom `decision create` and `goal set/complete` mutate state, while `lane checkin` and `wait list` read it. The current-turn bookkeeping exception allowlists literal flags. `ostrom connect` is explicitly denied in shell because it pairs or starts a daemon. `awb ops run-once` executes registered foreground work only for an eligible caller. | Bookkeeping has the same word and flag constraints. Pairing and job execution have separate authorization contracts. Leave all on their current paths until denial evidence warrants a separate proposal. [Bookkeeping](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2337-L2389) · [Connect](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2429-L2466) · [Jobs](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2810-L2827) |

## Tool and authorization

Use one opt-in local stdio server named `awb`, initially with one tool when
the install and pilot conditions below are met.
One registration makes the pilot easy to remove. Keeping the registered tool
set small controls schema costs. Use the supported Ostrom operation with its
normal validation. If the server invokes the CLI, pass a fixed executable and
argv without a shell. Exclude generic commands, runtime overrides and caller
identity from the tool schema.

The hook owns role, enrollment, turn and work-count policy. Match the exact
server and tool, validate the argument object, and apply the same Manager
exception as for the CLI. The server validates inputs at execution, checks
that the feature is enabled, and requires evidence from the trusted adapter
that this call passed the hook. A model-supplied role, an MCP server name,
or a plain stdio connection carries no authority. The same-user hook remains
a cooperative policy guard. Ostrom retains its own authorization.
[Existing normalization](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2898-L2910) · [Guard limits](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/docs/reference.md#L311) · [Ostrom caller validation](https://github.com/onsager-ai/ostrom/blob/381da802c1a0822ff028b2eccf6a2792ecd2d5bb/src/platform/checkpoint-validation.ts#L54-L71)

1. Declare `auth_token` as an optional string in the tool schema so the model
   can omit it on the initial call. Claude Code's docs leave forwarding of
   undeclared fields unspecified. [PreToolUse decision control](https://code.claude.com/docs/en/hooks#pretooluse-decision-control)
2. Run `PreToolUse` synchronously by leaving `async` unset, so Claude Code waits
   for the hook before executing the call. After the policy check passes, the
   hook writes a short-lived local record keyed by a fresh random nonce. The
   record binds `session_id`, `tool_use_id`, `tool_name` and a canonical hash of
   the arguments excluding `auth_token`. The hook returns
   `permissionDecision: "allow"` in `hookSpecificOutput` and sets
   `hookSpecificOutput.updatedInput` to the full argument object with
   `auth_token` set to the nonce. Tools marked with
   `_meta["anthropic/requiresUserInteraction"]` still prompt.
   [PreToolUse](https://code.claude.com/docs/en/hooks#pretooluse) · [Hook input](https://code.claude.com/docs/en/hooks#pretooluse-input) · [Decision control](https://code.claude.com/docs/en/hooks#pretooluse-decision-control) · [Tool approval](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool)
3. The server requires the token, looks up the record, and checks its expiry,
   tool name and argument hash. It recomputes the canonical hash with
   `auth_token` excluded. Before writing, it must atomically consume the record
   by renaming or unlinking it. A missing, stale, mismatched or reused token
   denies the write. A token supplied by the model without a matching record
   also fails. The fresh nonce distinguishes calls with identical arguments.
4. The server can compare the record's `session_id` with the
   `CLAUDE_CODE_SESSION_ID` it received at launch as a weak additional check.
   The environment value is fixed at server launch and can retain the startup
   ID after `/clear`, `--continue` or `--resume` without an explicit session ID.
   The primary binding is the nonce and its record.
   [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)
5. Optionally, use `PostToolUse` and `PostToolUseFailure` to confirm the outcome
   for audit by matching `tool_use_id`.
   [PostToolUse](https://code.claude.com/docs/en/hooks#posttooluse) · [PostToolUseFailure](https://code.claude.com/docs/en/hooks#posttoolusefailure)

Codex and Antigravity also require per-call authorization. Keep the server
disabled in each harness until it has a verified equivalent.

A Codex MCP process can write or use the network outside Codex's read-only
shell sandbox. Keep `awb` disabled in read-only Codex launches with
`-c mcp_servers.awb.enabled=false` or equivalent managed configuration, alongside
the existing rule to disable other configured servers. Exclude AWB writes
from Claude reviewer profiles and read-only Antigravity and T3 launches.
If a launcher cannot reliably exclude the server in read-only runs, keep it
disabled there. Apply the per-call check even when a client hides the tool.
[Read-only Worker setup](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/SKILL.md#L22-L28) · [Claude reviewer tools](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/SKILL.md#L43-L45)

## Harness registration

| Harness | Registration, inputs and approval |
| --- | --- |
| Claude Code | Register `awb` as a native stdio server for eligible pilot setups. `PreToolUse` already matches all tools and receives `tool_name` and `tool_input`. Add the exact `mcp__awb__ostrom_checkpoint_add` policy case. Keep native tool permissions and the hook's ability to ask. A native tool permission alone grants no Manager authority. [Setup](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/SKILL.md#L45-L51) · [Decision](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2565-L2581) |
| Codex | Later, register through `[mcp_servers.awb]` for eligible sessions and append an exact matcher to `hooks.json`. `PreToolUse` receives `tool_name`, `tool_input` and native turn context. Review the new hook with `/hooks` or `awb trust`. The hook converts asks to denials, so get any required approval through the normal user and turn flow. Existing T3 matchers do not cover AWB. [Matchers](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/scripts/workbench.mjs#L73-L79) · [Trust](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/SKILL.md#L53-L57) · [Turn check](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2745-L2770) |
| Antigravity | Later, register a native stdio MCP server where the operator enables and selects the workspace hook. Add the observed direct name to its explicit matcher and normalize `toolCall.name` and `toolCall.args`. The generic `call_mcp_tool` path currently allows non-T3 servers early. If AWB is reachable that way, check the exact `ServerName`, `ToolName` and structured `Arguments` before the early return. The hook returns allow or deny, with no approval prompt. [Setup](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/SKILL.md#L33-L37) · [Matcher](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/scripts/workbench.mjs#L3145-L3155) · [Adapter](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2596-L2637) |
| T3 | For a native harness in T3, start with that harness's registration and approval flow. If T3 supplies the server, use its environment or project MCP registration and restrict it to eligible callers. Verify the provider's actual direct and deferred payloads. The current deferred adapter unwraps T3 sends only. Leave T3-managed exposure off until the approval and verified caller and turn context reach the executor on all supported routes, including dispatch paths the native hook cannot see. Register through one path per session. [Deferred send adapter](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L422-L438) · [Harness coverage](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/docs/reference.md#L83-L91) |

## Install and pilot

- `awb install` and `awb update` register `ostrom_checkpoint_add` only when
  the default-off pilot flag is on and the installed `ostrom` CLI resolves
  and passes a version check against the version agreed with the Ostrom
  maintainer. If either condition fails, setup omits the tool and removes
  any AWB-owned registration for the tool. The client shows no unavailable
  tool and spends no context tokens on its schema. Register `awb` only if it
  has at least one eligible tool. `awb status` reports whether the tool is
  registered and why.
- On each call, the server checks that the supported `ostrom` CLI is still
  available. If it was removed or can no longer be used, return a clear error
  and make no write.
- Start the process with the client and exit with its stdio connection. Use the existing Node
  runtime, with no daemon or network listener. Have setup own only the
  registration it adds and report conflicts. `awb uninstall` removes that entry
  and any pilot-owned hook additions while preserving user configuration.
  [Setup ownership and trust](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/skills/workbench-setup/SKILL.md#L33-L59)
- Ostrom is maintained separately. Agree with its CLI owner on the supported
  invocation, identity handling, schema and supported version before shipping.
  Begin on one managed Claude Code setup after PR #411 ships. Before enabling,
  verify that a checked current-turn call with ordinary punctuation writes once
  and that missing hooks, unapproved callers, altered input, replay and read-only
  sessions cannot write. Stop with the CLI if the client cannot establish this
  boundary.
- Use the existing denial log before and after on the same setup and comparable
  workloads. Use `awb_version` to distinguish the #411 baseline from the pilot
  and `call_id` to join sampled rows to existing local call activity. Mark
  missing IDs as unclassified unless existing activity verifies the match.
  Review checkpoint and generic shell-policy denials and classify whether each
  was a false block of valid input. Report false denials per checkpoint attempt
  where activity gives an attempt count, along with raw counts and sample
  coverage. The denial log alone records neither successes nor which blocks
  were wrong. Inspect existing call results or Ostrom records for successes
  and unintended writes. Keep payloads out of the denial log and skip a new
  collector. Success means fewer false denials at comparable use, no observed
  unauthorized or duplicate writes, and no material increase in input tokens on
  comparable turns. A client that loads schemas eagerly pays for the tool
  definition in its model context each turn. Budget a few hundred input tokens
  for the one schema until usage confirms the cost. Use existing usage data and account
  for lazy loading and caching where the client reports them.
  [Denial log](https://github.com/onsager-ai/agent-workbench/blob/6922c0d5e478db29650d53db0cd8a7ec1a6dfd00/docs/reference.md#L228-L240) · [PR #411](https://github.com/onsager-ai/agent-workbench/pull/411)
- Roll back by turning off the flag, running setup to remove the pilot
  registration, and restarting affected sessions so they drop the server and its
  cached schema. The execution check honors the disabled flag, and users
  resume the existing CLI workflow. Roll back on an unauthorized write,
  duplicate write, missing enforcement path or insufficient evidence of benefit.

## Open questions for the owner

1. Approve a write pilot? Start with checkpoint add on one managed Claude Code
   setup, subject to Ostrom maintainer agreement and verified per-call enforcement.
2. Decided. Keep the existing Manager and turn rules, require a single-use
   token for each call at execution, and expose no writing server to read-only
   sessions. The Claude Code docs verify the hook mechanism. End-to-end
   enforcement remains a pilot check.
3. When should the pilot expand? Review the denial sample and existing usage
   first. Add an adapter or a second command only if the evidence justifies it.
