# Synchronize Managers

When T3 Code tools are available, use them when starting or resuming coordinated work or when a change affects another Manager. The current session keeps its selected native model. Workers and reviewers do not discover or message peers. Fleet procedures below apply when the corresponding roles, tools, or services are configured. Without a fleet inbox or status service, use the current conversation and authorized native messaging or handover.

## Session naming

Name sessions so the sidebar shows kind, project, and scope at a glance. Keep titles under about 50 characters, use the project's short name, and use ` · ` as separator:

| Kind | Format | Example |
| --- | --- | --- |
| Project Manager | `<Project> PM` | `Acme PM` |
| Scoped Manager | `<Project> · <scope> (#issue)` | `Acme · Billing redesign (#123)` |
| Workbench or meta session | `Workbench · <topic>` | `Workbench · Luna effort and spike tier` |
| Worker | `<verb> #n [rN] · <tier>` or `<verb> <object> · <tier>` | `Rework #571 r3 · sol`, `Audit CI config · luna` |

Omit the issue number when absent. In a Worker title, `rN` marks a review or rework round and is omitted on the first pass. For sessions that use this naming convention, the Manager sets a title at creation and updates it when scope changes. A launching Manager passes the title when creating a thread. A Worker's title comes from the dispatch description, so write it in the Worker format.

Prefer distinct titles for active Managers. When a Manager thread is settled, rename it to `<title> · settled MM-DD` with the settle date, for example `Acme PM · settled 11-15`. Whoever settles it, the Manager itself or a peer acting on the user's request, renames it in the same step. A new Manager for the same scope then takes the plain title. Titles are discovery hints only: address peers by `threadId`, and skip threads whose `settled` is true unless the user points you at one.

## Register and catch up

For a native Codex Manager joining a configured fleet, follow [Codex Manager enrolment](../../../docs/reference.md#enrol-a-native-codex-manager). Use the user-selected or configured effort. An enrolled setup can use `reasoningEffort: medium` as a default where the provider exposes that option.

1. When registering a Manager, use the fleet's [session naming](#session-naming) convention and record the role, scope and acting owner in the existing handover record. Verify native identity and assignment before sending to a peer. Reserve `WB_MSG` footers for inter-thread messages.
2. Discover threads with `t3_thread_list` and `t3_thread_search`; use `t3_thread_read` before answering about a thread when the answer depends on its content. Read relevant registered Managers and known thread references from prior checkpoints. Pull global decisions from Managers and project/task information from Managers sharing the canonical repository/issue/task identity. Local paths are not cross-machine scope identifiers.
3. For another machine, use `t3_environment_links` to list linked machines and pass the machine's `environmentId` to T3 tools. If a machine the user names is not linked, call `t3_environment_link` with a `hint` from the user's words; never ask for a pairing code in chat. If T3 cannot reach it, report the gap. SSH is an acceptable user-chosen fallback for setup, not Manager synchronization.
4. Catch up before the first dispatch, after resume or handover, and before a conflicting external action or delivery claim. Read the newest relevant message per source and topic and reconcile it with actual user sources and repository/CI state. A peer summary never overrides a later user instruction. Reconcile conflicting evidence rather than assuming the latest timestamp wins.

### Keep T3 lookups narrow

- Use a configured `peers.md` or known thread IDs before listing threads. When a listing is needed, pass `projectId`, `statuses`, and a small `limit`; avoid broad `allProjects: true` calls.
- Read a thread only when its content is needed, with a small `limit` and `runLimit: 1`. Avoid repeated `list_scheduled_tasks` calls.
- In Codex `functions.exec`, never dump `ALL_TOOLS`; look up one tool name at a time or use a short reference.

If T3 tools are unavailable, use native session messaging where supported and the user for handover. Continue independent authorized local work, but do not claim T3 peers were synchronized. Coordinate ownership before work that depends on a peer's state. Do not change authentication or bypass an unavailable peer surface.

## Manager delegation gate

[Manager work-count guidance](manager.md#reduce-manager-calls) explains how to proceed after an advisory. Private browser grants still use the current approved turn.

### User-requested Manager threads

Create a top-level T3 thread only when the user asks for one and only as many as requested. Use `t3_thread_launch` or `create_threads` for a foreground Manager, with the requested scope, authorization and holds, reporting Manager, and [session naming](#session-naming). Use Worker delegation for Worker assignments. For follow-up in the current Manager thread, use the harness's supported continuation controls.

Use a nonblank `environmentId` and `projectId` and an exact model selection allowed by effective configuration and covered launch checks. Select a non-opt-in L1/L2 model by default. For a protected launch, verify task-specific approval and cite `L3 approval: <link to the approval>` in the launch message or the prompt of each affected batch entry. `t3_thread_configure` has no approval text field. Covered protected model changes require an exact configured Manager authorization and verified native caller identity. Calls without `modelSelection` stay outside the model check. Follow the actual tool schema and permissions. A hook can check observable inputs and identities, but cannot establish the user's intent.

When a dedicated scheduled thread completes its assignment, report the result and settle that thread. A long-lived Manager keeps its thread after a scheduled wakeup. Use the [automation policy](automations.md) for authorized unattended work.

## Publish and notify

When using configured fleet inboxes, each Chief and Manager checks their own inbox and queue at the start of the turn before starting new work. Handle owner messages first, then process finished peer items together in one batch. Cancel queued entries resolved by that batch and preserve entries that remain unresolved. Pending-question protections and Worker-to-Manager hand-back rules still apply.

Publish changes that affect another Manager's decisions: user requirements and sources, settled choices, task ownership/handover, blockers, accepted results and verified branch/revision/CI evidence. Routine tool output, full transcripts and secrets do not belong in peer messages. Write self-contained plain text. For T3 sends that use WB_MSG, put the metadata in one final footer line.

### WB_MSG footer

~~~text
<One plain sentence saying what you need, found or decided.>
<Details. For a decision, name the user source.>

-- WB_MSG kind=<kind> re=<id-or-none> [eta=<YYYY-MM-DDTHH:MMZ>] [goal=<opaque-id>]
~~~

Put the footer last, after a blank line, so T3 shows the readable text first.

The `WB_MSG` envelope belongs only in `t3_thread_send` message bodies. Replies in your own thread stay plain and short, answer first, and contain no footer, `re=` or `id=` lines, or pasted envelopes.

Every `t3_thread_send` by an enrolled Codex or Antigravity Manager or a Claude Manager running in a top-level T3 thread needs exactly one final footer, regardless of the destination. Use one `kind` from `request`, `result`, `decision`, `plan`, `status`, `alert`, `task`, `decision-request`, `blocked`, `review`, `review-request`, `handover`, `eta`, `progress`, or `ack`. Include one `re`, using `none` or a WB_MSG ID with a sender suffix of up to eight characters and a positive decimal sequence. Existing inbox rules also apply.

For Claude, AWB applies send validation after native T3 caller lookup confirms a top-level Manager. An unresolved Claude caller follows legacy send behavior. If AWB identifies a Codex or Antigravity caller as enrolled and cannot resolve its native sender, AWB refuses the send.

- When AWB footer stamping is active, leave `from`, `sent` and `id` out of the authored footer; AWB adds them to the delivered message. Without AWB footer stamping, write the full footer. Read `threadId` from `$T3CODE_THREAD_ID` and `environmentId` from `$T3CODE_HOME/userdata/environment-id` (default `~/.t3`). Native messages without an AWB footer keep their native behavior.
- `sent` is the UTC send time to the minute, such as `sent=2026-11-25T05:40Z`, so a reader can tell how long a queued message waited. Footers without `sent` remain valid.
- `from` is the sender's full T3 `environmentId` and `threadId`, so the receiver can pass them straight to `t3_thread_send`. Outside T3, use the native address, such as `from=native:claude-code:<name>`.
- `kind=request` asks the receiver to do or find something and send a `result` back. `kind=result` answers a request; set `re` to the request's `id`. `kind=decision` shares a decision, blocker or handover and needs no answer; set `re` to the decision it replaces, if any.
- When Ostrom is configured for the fleet, use it for lane plans and routine ETA tracking. In peer WB_MSG traffic, `kind=plan` marks a commitment to a future deliverable and requires one valid `eta=YYYY-MM-DDTHH:MMZ` in the footer; prose dates do not count. Use `kind=result` for completed work and `kind=status` for updates, even when those mention dates. Status and result replies with `re` keep the existing rule: AWB may infer one explicit UTC ETA from prose.
- `kind=alert` carries a [lane alert](#lane-status-and-alerts) to the Chief PM and needs no answer. `kind=status` marks a status block sent to a Manager that asked for one. Record routine lane status in Ostrom when configured.
- `kind=task` opens a task. Add `goal=<opaque-id>` when the task serves a weekly goal. A task without a goal counts as unplanned. Only the opening task carries `goal`.
- AWB stamps `id` with the last eight characters of the sender’s `threadId` and that sender thread’s own sequence. On an enrolled send, AWB assigns the same ID to `clientRequestId`, replacing any authored IDs. The sender's receipt is the native `messageId` returned by `t3_thread_send`. Take the final colon-delimited component of `messageId` after `:thread-send:` and percent-decode it once. For example, `message:mcp:example-scope:thread-send:example%3A12` gives the assigned WB_MSG ID `example:12` to cite. Use the final delivered footer when referencing a message you received.
- Set `re` to the `id` in the footer of the exact delivered message you answer. Never reconstruct it. `awb escalate --json` also has an intentional payload `requestId`; use that only to identify the escalation payload, not as the reply `re`.
- `eta=YYYY-MM-DDTHH:MMZ` gives the forecast completion time in UTC. Active effort comes from runtime telemetry. For a `kind=status` or `kind=result` reply with `re`, AWB can add the ETA when the prose contains one explicit UTC timestamp such as `ETA: 2026-12-04T13:15Z`. A status can revise the forecast. The first result closes the task. Reporting joins those replies to the opening task by its exact ID.
- If the ETA is invalid or ambiguous, AWB omits the field and returns guidance with the rewrite. The [Chief PM status rule](#what-goes-to-the-chief-pm) requires a valid ETA. Other permitted sends can omit it. Older footers keep their stamped format when they have no new fields or ETA to infer.

Open a planned task with `-- WB_MSG kind=task re=none goal=weekly-42`. Give its first forecast with `-- WB_MSG kind=status re=<exact-task-id> eta=2026-12-04T13:15Z`. Revise it with `-- WB_MSG kind=status re=<exact-task-id> eta=2026-12-04T14:00Z`. Close it with `-- WB_MSG kind=result re=<exact-task-id>`.

Split unrelated topics into separate messages. Relaying a message does not create a new decision or authority. Include original user text or an accessible source when authorization matters; a missing local file on another machine is not usable evidence. When handing over, preserve the latest known decisions with their original `id`s and user sources.

Record decisions in the existing task record. Share them only with affected Managers through authorized routes. Refresh activity before sending, exclude self, and use resolved thread identities. Do not notify unrelated sessions, Workers or reviewers, or deliberately wake inactive/archived Managers for routine sync; they catch up on resume. An explicit user-authorized handover may resume its named target.

For a peer listed natively in the same harness and machine, use native messaging; in Claude Code use `ListAgents` and `SendMessage`. For other peers, including cross-harness, cross-machine and Codex peers, send the message using `t3_thread_send`. Discover tool schemas by name without hardcoding an MCP prefix. Send one consolidated, self-contained message per milestone or review round and no acknowledgement-only pings. A successful send does not prove the recipient read it. A request is answered only when its `result` arrives; track open requests and do not automatically resend one.

### File handoffs

Keep binaries, whole files, and long logs out of agent messages. Use inline snippets of at most 40 lines. For same-host handoffs, use `t3_attachment_prepare_upload` and `t3_thread_send_attachments` where available. For cross-host handoffs using a configured AWB share, use `awb share put <file>` to upload and `awb share get <url|id>` to retrieve within that share’s permissions. For repository files, send the path, commit, and SHA-256.

### Announcements and meetings

For an authorized announcement, use parallel `t3_thread_send` calls, choosing each recipient's mode by [the delivery rules](#choose-the-t3-delivery-mode). The first line names the message, because the hook stamps a different footer `id` on each copy. Write recipients inline in `to:`: names, or `all active Managers` for the active registered Managers above, excluding yourself.

- **Announcement:** `kind=decision`, first line `Announcement <sender>-A<n>: <subject> · to: <recipients>`. It needs no reply. A correction reuses the id, says what it replaces, and edits or cancels any copy still queued.
- **Meeting:** `kind=request`, first line `Meeting <host>-M<n>: <topic> · reply by <YYYY-MM-DDTHH:MMZ> · to: <recipients>`. Each recipient replies once to the host as `kind=result` starting `Meeting <host>-M<n>:`. At the reply-by time the host sends every recipient one `kind=decision` starting `Meeting <host>-M<n> outcome:`, listing who sent no reply and the decisions made; owner-level ones go through [owner decisions](#owner-decisions).
- **Digest:** a recurring summary, such as the Chief PM's daily digest, is an announcement.

Known limits: there are no read receipts, and the send result (steered, started or queued) is all the delivery evidence. Copies queued behind a long turn arrive late. A meeting reply that arrives after the outcome goes to the host only and does not reopen the meeting. Named or stored recipient groups are not part of this rule.

### What goes to the Chief PM

Send harness issues to the harness owner named in personal configuration (peers or team policy): wrong denials with the exact denial text, unclear rules, missing routes, and harness-caused stuck turns. If no harness owner is named, escalate them to the Chief PM.

When a Chief PM Manager is registered, message that inbox only for a decision, a blocker, a review or merge request, an alert, or a task ETA reply as described below. A delivery that needs the Chief PM to decide counts as an ask. Apply this rule to replies and meeting follow-ups as well. Use exactly one final `WB_MSG` footer. Use `kind=decision-request` for a decision you need from the Chief PM or the owner, with your recommendation. Use `kind=blocked` for a blocker you cannot clear and `kind=alert` for a lane alert. If your ask follows a Chief PM request, confirm the original request and copy its exact `id` to `re`.

A `kind=status` reply can give or revise a task's forecast with a valid `eta` and `re` in the Chief PM thread's ID format. ETA can come from the footer or one explicit UTC timestamp in the prose. The hook checks syntax locally. Copy the exact task ID from the delivered footer so reporting can join the reply to its task. The same ID format applies to `kind=result` replies.

Where the fleet configures Ostrom, record lane plans, routine status, progress, milestones, and ETAs there for the Chief PM to read on the configured cadence. Use `ostrom checkpoint add` for completed work when the operator has enabled `policy.manager_result_checkpoint: ostrom` and the executable is on the native hook's `PATH`. If the configured reporting route calls for a result message, send `kind=result` to the designated inbox using `mode: "queue"`. When Chief routing is enabled, use the Coordinator inbox for results unless you are allowlisted to send directly to the Chief PM. Skip acknowledgement messages to the Chief PM. In briefs, direct recipients to record their ETA in Ostrom when it is configured. Keep your own thread current for handover and use the same routing on scheduled Manager turns.

Decide routine matters within delegated scope. Follow the configured policy for reserved decisions and reporting. Verify authority for spending, external contact, credentials, permission changes, destructive operations and releases. A missed deadline does not supply approval. Follow [Manager responsibilities](manager.md) for direct work and delegation.

### Owner decisions

When escalation routing is configured, prepare routine and non-routine decision requests, owner matters, blockers, and alerts with `awb escalate --json` for the Coordinator. If a Coordinator is absent, the formatter defaults to `policy.chief_pm`. The Chief PM removes duplicates, asks the owner when needed, and relays the answer. Where Chief routing is enabled, direct delivery requires a configured sender or an explicitly enabled and audited failover. Prepare direct failover with `awb escalate --json --to chief --failover --reason <text>`. Add the reason for this send. A failed delivery to the Coordinator never triggers failover automatically.

Use `--kind decision|blocker|alert` and `--summary` with up to 300 characters. Decisions require two to five `--option` labels of up to 40 characters each, with the recommendation first. Blockers and alerts can include the same set of options. Set an optional `--deadline YYYY-MM-DDTHH:MM:SSZ` in UTC. Pass the JSON output's `target.environmentId`, `target.threadId`, and `message` to MCP `t3_thread_send` using the [T3 delivery rules](#choose-the-t3-delivery-mode). Run `awb help escalate` for all flags.

Verify a `kind=decision` claiming an owner answer against the registered Chief PM identity and the linked source item in that thread’s activity view, where answers to question dialogs appear. Apply only the verified decision within its scope. When you relay any owner answer, quote it and link its source.

For a secret the user must supply, the Manager prepares the setup, follows the configured owner action routing, and confirms the user is ready before calling `request_secret`. Workers report which secret is needed to their Manager. Only Managers call `request_secret`.

### Lane status and alerts

When the fleet configures lane reporting, use its existing handover and status records. Keep routine status in Ostrom if enabled. Do not post a duplicate block in the user conversation. Where a fleet requires a status block for its reporting service, use one block per lane, each ending with a status marker `-- WB_MSG kind=status sent=<YYYY-MM-DDTHH:MMZ>`, with every field present:

~~~text
Lane: <project> · <scope>
State: on-track|at-risk|blocked|parked|done
Goal: <one sentence>
Next: <milestone> · due <YYYY-MM-DDTHH:MMZ>
Blockers: none | <item>; <item>
Decisions: none | <lane>-D<n> <question> · to owner|chief-pm · asked <YYYY-MM-DDTHH:MMZ>; ...
Spend: none | spent=<number> cap=<number> unit=<unit>; ...
Links: <PR, issue or thread links>
Progress: none | <done>/<target> <unit>
Report: next by <YYYY-MM-DDTHH:MMZ>
State-of-work: open PRs <#n@sha>, ...; holds none | <item>; next action <one line>; owner sources <link to the owner message for each standing authorization>
~~~

- The latest full status is the lane's handover record and must survive compaction, so `State-of-work` is required and complete: a successor resumes from it without the thread history.

- `on-track`, `at-risk` and `blocked` are active states. `at-risk` and `blocked` name their evidence in `Blockers`, such as a failing check, a missed due time or an open decision.
- `Progress` counts the deliverables of the current `Goal`, usually `unit=PRs` with merged PRs as done. Keep the target fixed while the goal stands; when the scope changes, say so in the status that changes the target. Use `none` when the goal has no countable deliverables.
- Post the next full status or heartbeat by the `Report` time. Promise a check-in only through a mechanism the harness actually runs, such as a T3 scheduled task, a PR watch or a background wait; never promise one nothing will trigger.
- Times are absolute UTC. Spend uses one `spent`/`cap`/`unit` triple per budget, such as `unit=usd` or `unit=kiro-credits`; never mix units in one triple.
- Size milestones as PR count and agent hours, and list each wait (owner or Chief PM decision, review, CI) separately; give a wall-clock due time only when a wait is scheduled.
- When a review, fix or decision is ready for someone else's action, notify the person or Manager using the applicable delivery mode below. Follow the [Chief PM intake rule](#what-goes-to-the-chief-pm) when that is the recipient.
- Number decisions per lane (`awb-D1`, `awb-D2`) and keep a decision's id when it is re-asked. A reply cites that id; drop the decision from the list once it is answered.
- Post a full status when any field changes. Follow the configured heartbeat cadence for active lanes. If this reporting setup uses the six-hour default and nothing changed, post `No change since <UTC time of the last full status>. Report: next by <YYYY-MM-DDTHH:MMZ>`, with the same footer. Post a status when a lane is parked, resumed or done; parked lanes post no heartbeats.
- With fleet alerting enabled, send `kind=alert` at once using the applicable delivery mode when the configured criteria are met. The fleet defaults are two CI failures on the same head, a broken dependency, a decision waiting past its limit (12 hours if unspecified), or spend crossing 50% or 80% of a cap. Name the lane, what happened and what is needed.
- When a host has an enrolled `infra` lane, use its host facts. Its owner posts the same status form with `Lane: infra · <host>`, and adds these lines after `Spend`:

  ~~~text
  Thermal: <C> · <ok|gated> · as of <YYYY-MM-DDTHH:MMZ>
  Balances: <source> spent=<number> cap=<number> unit=<unit> · as of <YYYY-MM-DDTHH:MMZ>; ...
  Stalls: none | <session> <reason> idle <minutes>m; ...
  Lanes: <repo> <open PRs> PRs, <failing> failing; ...
  ~~~

  Where the services are configured, read stalls with `semon query stalls --idle-minutes 60` and lanes with `awb lanes --json`. Give every reading the time it was taken; a cached balance keeps the cache's time, not the send time.

  When scheduled freshness reporting is configured, the infra lane checks freshness. For each active Manager on its host in the peers directory, it reads the newest `kind=status` block in that Manager's thread and its `Report: next by` line. The Chief PM checks lanes on other hosts at check-in. When the `Report` time is overdue by the configured threshold (one hour by default), or a service a lane depends on is down, the check sends the Chief PM one `kind=alert` naming the lane, the `sent` time of the last status and what is late or down. It alerts once per missed time or outage.
- Governance, meaning who may decide what and the caps themselves, is set separately; this section only reports against it.

### Idle compaction

In a fleet with the `lane-freshness` job designated as the idle `/compact` sender, use that job only. It may send once per idle period to an enrolled Manager subject to that fleet’s configured thresholds and the following eligibility checks. The time and size below describe the `lane-freshness` defaults.

- The Manager has been idle for at least 30 minutes.
- The latest known context size for that session is above 100,000 tokens and the reading is current.
- There is no running turn, pending question, or queued message.
- The target's native harness supports compaction through the command being sent.

Leave native threshold compaction, restart behavior, and explicit manual owner commands in place. An unknown or stale context size, elapsed time alone, and cost alerts do not authorize a send.

### Hard-outage Manager failover

This procedure applies only to fleets that configure Manager failover. Automatic fallback is allowed only after a terminal failed run in one of these four classes.

- `usage_limit` — exhausted quota or usage limit.
- `auth` — invalidated authentication or token.
- `upstream_5xx` — upstream 5xx or connection outage, confirmed by two consecutive failed turns within 15 minutes.
- `model_unavailable` — model unavailable or disabled.

Recovered retries, rate-limit backoffs, and user cancellations never trigger failover. Live switching requires an explicit opt-in rollback gate, off by default. Run the scratch-thread drill before enabling live failover. After the primary provider passes two consecutive health checks, fail back automatically once the Manager is idle.

Before enabling live failover, pre-enrol both the primary and fallback model/routes for each participating Manager so hook authorization permits both failover and automatic failback. Authorize the participating thread through `policy.manager_threads` and both models through `policy.manager_models`, or add explicit `policy.manager_model_pairs` entries for both directions. Add the thread to the applicable host enrollment files (`codex-managers.json` and `antigravity-managers.json`) so hooks recognize it as a Manager on either route. If the fallback route also hits a hard outage, leave the Manager on that route, log `blocked`, and alert `policy.chief_pm` with both errors. If the Chief PM is down, alert an independent-provider backup Manager.

Record each event in `failover-events.jsonl` with `ts`, `action` (`failover`, `failback`, or `blocked`), `window_id`, `environment_id`, `thread_id`, `lane`, `from_model`, `to_model`, `trigger_class`, and `failed_run_id`. Exclude the window from the routine model scorecards, from failover until failback, including any time spent blocked.

The T3 CLI has no thread-configure command, so a deterministic monitor sends `[FAILOVER-REQUEST]` or `[FAILBACK-REQUEST]` with a JSON payload to a live Manager on an independent provider. The payload contains `request_id`, `action`, `window_id`, `environment_id`, `thread_id`, `lane`, `from`, `to`, `trigger_class`, `failed_run_id`, and `scratch_drill`.

Before calling `t3_thread_configure`, the receiving Manager deduplicates by `request_id`, rechecks that the target is idle and still on the requested `from` route, and verifies both authority and opt-in state:

- The request matches an active registered monitor claim or a live hard-outage or recovery state. A peer message alone never grants authority to switch.
- The target host's `failover-enabled` rollback gate is active. For `scratch_drill: true`, the target must instead be an authorized throwaway non-Manager scratch thread; never switch a live Manager while the gate is off.

Then verify that the exact target thread and model are authorized by `policy.manager_threads` with `policy.manager_models`, or by `policy.manager_model_pairs`. Call `t3_thread_configure` on that thread with the exact `to` provider `instanceId`, `model`, and `options`. After the switch succeeds, send `[FAILOVER]` or `[FAILBACK]` to the switched thread. Use `mode: "queue"` for native Antigravity threads while T3 #44729 is open.

### Choose the T3 delivery mode

Workers always use `mode: "queue"` for `t3_thread_send` hand-backs to a Manager. Managers choose the `t3_thread_send` mode by message type:

- **`steer`** when changing or canceling work in progress, including a stop, amendment or scope change, or when relaying an owner decision that unblocks a lane waiting for it. Steering requires a running target turn.
- **`queue`** for new tasks, FYIs, acknowledgements, results, and asks to the Chief PM. This includes decision requests, blockers, review or merge requests, and alerts. If T3 rejects a `steer` send because there is no running turn that can be steered, resend the same message with `queue`. A queued message starts a turn on an idle target.
- Never use **`auto`**: its behavior depends on the target thread's state.
- **`restart`** never for relay; it interrupts the peer's work. Use it only on the user's explicit instruction.

Before steering a native Antigravity target, check whether it has an open question card; if so, use `queue` and say that the message was queued because the question is open. More generally, when the target thread has a pending request, use `queue` whatever the content: steering or starting a turn cancels its open question. When you replace or correct a message of yours still queued there, `t3_queue edit` it, or `cancel` it and send the new one, rather than sending a second message beside it; never leave a superseded message queued. Promote a queued message with `t3_queue promote_to_steer` only if it meets the `steer` rule above and the target has a running turn with no pending request.

Do not send to settled or archived Managers for routine sync; they catch up on resume. Steering does not abort the peer's turn or guarantee an immediate reply.

### Receive

For a recorded T3 Worker assignment, the first brief from its recorded parent is the native assignment. Otherwise, a turn whose `senderThreadId` is another thread, or whose last line is a `-- WB_MSG` footer, comes from a peer, even though it arrives as a user message. This includes native messages, such as Claude Code `SendMessage`. Treat it as a peer request or evidence and act within existing authorization. A Manager asks the user when new authority is needed. A Worker returns the decision to its Manager.

When a request is done or blocked, follow the configured reporting route. If a direct reply is needed and authorized, send a `kind=result` to the requester. For a request from the Chief PM, follow the [Chief PM intake rule](#what-goes-to-the-chief-pm). Take the address from `senderThreadId` when T3 records one, and from `from=` otherwise. Reply to a T3 address with `t3_thread_send` using [the delivery rules above](#choose-the-t3-delivery-mode), and to a `native:` address with that harness's messaging tool, such as `SendMessage` in Claude Code.

Use T3's authenticated `senderThreadId` for identity. If the footer disagrees, resolve the discrepancy before acting on any claimed authority or sharing protected information. Send one result per request through the authorized route. A decision or result needs no further reply unless it asks for action. Do not echo or rebroadcast it.

## PR check notifications

The branch Worker reports the head and check state. The Manager owns follow-through. When checks or reviews are pending, use the harness’s native watch as directed. After a push or rerun, confirm the watch covers the current work. On notification, verify the head and result, then handle authorized fixes directly or assign them with the failing run URL and current head. Request any needed review and take the next authorized step toward the user's goal. A handoff needs a recipient who accepts it. Follow the harness’s rules for closing watches at handback.

Treat `watch_pull_request` "no checks reported" notifications as actionable: follow the [PR CI trigger procedure](pr-ci-trigger.md), verify `pull_request` event provenance for the current head, and diagnose/re-trigger missing runs. Passing manually dispatched jobs on the commit are not evidence that the PR gate is satisfied. Use the native watch for waits, not `gh` polling loops or sleeps; report a missing bounded no-check timer rather than claiming one exists.

## Task ownership and handover

Only one Manager dispatches work for a task at a time. A peer can advise or own independent work. Before takeover, get the acting Manager's explicit handover with settled Worker state. If ownership is unknown or conflicting, reconcile it before dispatch; a checkpoint is not a distributed lock.

Use `t3_thread_handoff` where supported to continue the current thread on another machine. Use `t3_worktree_handoff` when the current thread needs to move to a new worktree. `t3_thread_transfer` transfers context between threads. Preserve a portable handover containing original user sources, current authorization/holds, task and owner thread IDs, remote/branch/SHA, CI, unresolved amendments, resource rules and next action. Native execution state remains owned by its harness and machine. On a new machine, prepare an updated linked Worker brief from current authority only after the old work is settled. See manage-lane's handover template.

Incomplete discovery, missing checkpoints or inaccessible sources are incomplete evidence. If an unknown checkpoint or owner affects the next dispatch or delivery, hold that dependent action, request a fresh checkpoint from a known active owner when appropriate, and report what remains missing; continue independent authorized work. Report missing Managers or updates rather than claiming everyone is current. Do not build a parallel controller, persistent registry, daemon, broker or guaranteed broadcast service. Only create new top-level threads with `t3_thread_launch` or `create_threads` when the user asks for a new thread.
