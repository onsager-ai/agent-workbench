# Lane identity in Agent Workbench

**Status:** shadow-only implementation draft. Legacy remains the default and supplies the live policy decision in every supported mode.

## Purpose and boundary

Agent Workbench currently stores Manager identity in compiled `workers.json` and in separate Codex and Antigravity enrolment files. A lane move can therefore leave local policy and enrolment pointing at an old thread. This design adds a locally cached roster as the mapping between stable lane IDs and current owner threads.

This is the AWB portion of the migration only. It covers roster sync, install and update integration, hook identity resolution, shadow comparison, and acceptance criteria. Other consumers and policy-file migrations remain later work. This draft does not authorize production activation or deployment.

## Current implementation points

- `skills/workbench-setup/scripts/workbench.mjs`: `Setup.install()` compiles and atomically writes `workers.json`; `Setup.update()` refreshes distributed skills and then launches a fresh install process. Roster sync is an explicit operator command for this draft.
- `bin/awb.mjs` and `skills/workbench-setup/scripts/workbench.mjs` dispatch `awb sync` and `awb mode` to the installed setup skill. `awb status` shows roster diagnostics when it finds a saved mode, roster snapshot, sync record, or shadow evidence. `awb status --json` reports roster state whenever the orchestration skill is available.
- `skills/orchestrate-harnesses/scripts/worker-context.mjs`: reads local T3 state and exposes `topLevelT3Thread()` and `t3WorkerTier()`. Use this local lineage evidence; the hook must never call the roster service.
- `skills/orchestrate-harnesses/scripts/policy-hook.mjs` keeps live enrolment, routing, and the order of send checks. Its roster evaluation records caller role and Chief inbox footer comparisons.
- `skills/workbench-setup/scripts/policy-resolver.mjs` and `typed-rules.mjs`: these resolve and evaluate policy rules. The roster supplies identity facts to the existing adapter; it does not introduce a second policy compiler or alter rule precedence.
- Existing behavioral coverage is concentrated in `tests/policy-hook.test.mjs`, `tests/workbench-setup.test.mjs`, `tests/denial-metadata.test.mjs`, and `.github/validate.mjs`.

## Proposed roster lifecycle

`awb sync` uses `ostrom roster snapshot` to fetch and validate the complete `ostrom-roster/v1` snapshot. It writes the exact response bytes to `~/.local/state/agent-workbench/roster.json` as mode `0600` using a temporary file in the same directory followed by atomic rename. AWB preserves the last good roster and enrolment files if transport, validation, or publication fails.

The response is UTF-8 JSON. It contains `schema: "ostrom-roster/v1"`, a strictly increasing integer `generation` of at least `1`, and equal `as_of` and `generated_at` timestamps in RFC 3339 UTC ending in `Z`. The `lanes` array is sorted by `id`. Snapshot bytes are stable within a generation.

| Lane field | Required value |
| --- | --- |
| `id`, `name` | `id` matches `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`. `name` is a display label of at most 120 characters. |
| `state`, `role` | `state` is `active` or `parked`. `role` is `chief_pm`, `coordinator`, `lane`, or `observer`. |
| `host`, `env`, `thread` | Strings or `null`. Active owned lanes have a logical host ID, environment ID, and T3 thread ID. |
| `harness` | `claude`, `codex`, `antigravity`, or `null` when unknown or parked. |
| `previous_threads` | Up to five `{env, thread, moved_at}` records, newest first. `env` and `thread` are strings. `moved_at` is RFC 3339 UTC ending in `Z`. An empty history is `[]`. |
| `paths`, `repos` | Arrays of up to 16 strings each. Path strings are at most 256 characters and repository strings at most 128 characters. |

Reject unsupported schemas, invalid records, duplicate lane IDs, and an `(env, thread)` pair that owns more than one active lane. The server enforces active-owner uniqueness and AWB checks it before publishing any output.

Use the existing `/v1` read authentication through the Unix socket, loopback HTTP with a read-authorized bearer token, or verified Access read. Set a 5-second client timeout, expect about 8 KB, and enforce a 40 KB response ceiling. The endpoint sends `ETag: "ostrom-roster-v1-<generation>"` and `Cache-Control: private, no-cache`. AWB sends the accepted ETag as `If-None-Match`. A `304 Not Modified` counts as success when it confirms a usable local snapshot.

Successful sync, including a confirmed `304`, records a local `synced_at`. `awb status` warns when the last success was more than 24 hours ago or the last attempt failed, and reports a missing or invalid local roster. An unchanged `as_of` can describe the current generation for days. The hook skips roster freshness checks.

On Windows, `awb sync` uses the Ostrom executable on `PATH`. For an npm-generated `ostrom.cmd`, AWB recognizes the Node shim and starts its Node entry point directly so the ETag keeps its literal quotes.

If `roster.json` is invalid, `awb sync` stops before invoking Ostrom and records the failure when it can update `roster-status.json` safely. Restore a verified copy of the last accepted `roster.json` and retry. If a newer generation is available and `roster-status.json` still records the last accepted generation, move only `roster.json` aside for inspection and rerun `awb sync`. AWB requires a newer generation when it has a recorded generation and no valid snapshot bytes. Keep `roster-status.json` during recovery. If both the local roster and the recorded generation are unavailable during recovery, restore a verified copy of either file before retrying.

Derive roster enrolments from active lanes whose `env` exactly matches the local T3 `userdata/environment-id`, then split by `harness`. The roster `host` label is informational for AWB enrolment; do not infer it from the machine hostname or require it to be unique. Parked lanes and lanes without a matching harness are excluded. If matching lanes have multiple `host` labels, sync still succeeds and `awb status` reports a warning. Use T3 threads for Codex enrolment; resolve native Codex session IDs from local harness or orchestrator state only if a consumer requires them. Write generated projections separately from live legacy enrolment files so `legacy` and `shadow` keep their existing inputs. Switching the authoritative identity decision is part of promotion to `roster`.

`awb sync` reports failures and preserves the last good copy. Install and update work without a roster. After Ostrom completes an authorized lane move, run `awb sync` on each affected AWB host as the final AWB step. Check `awb status` on each host and report its accepted generation and any environment host-label warning.

The hook uses only the local file for roster data. Shadow records mark a missing or unusable roster as unavailable. The live checks still use legacy policy.

## Hook identity and Chief checks

Resolve caller role from lineage before considering lane ownership:

1. A T3 thread with a parent is a Worker, regardless of whether the harness also supplies a native `agent_id` or equivalent marker.
2. A Manager is recognized only when the caller has no parent and its exact T3 environment and thread match the current owner of an active lane in the local roster.
3. A native Worker marker remains an additional Worker signal. It cannot promote a child or an unmatched top-level thread to Manager.
4. Do not resolve a role from display names, thread titles, paths, or inferred model tiers.

Apply the same order to Claude, Codex, and Antigravity paths, including native and deferred send envelopes. Worker sends to configured inboxes and recognized Managers require explicit queue mode. The hard send-mode check runs before the routine inbox advisory and footer rewrite. Diagnostic roster evaluation leaves this order intact.

For shadow comparisons, find the current owner in the snapshot by exact environment and thread. When Claude's native session maps to a T3 thread, use its lineage before consulting the ambient T3 thread ID. An ambiguous native mapping cannot supply a roster owner. Live routing continues to resolve the configured thread literals.

For Chief-directed messages, match the target environment and thread against the current active Chief owner. The roster comparison correlates `WB_MSG re=` with the current owner's message-reference prefix or an eligible previous owner's prefix. The server supplies the five most recent records at most. At evaluation time, the hook compares each `moved_at` with the local clock and accepts previous records from the past 30 days for reference correlation only. The configured Chief address still drives live routing. Chief inbox and WB_MSG footer guidance are defaults.

## Shadow rollout, promotion, and rollback

Keep one setting in AWB state and report it in `awb status`:

| Mode | Policy decision |
| --- | --- |
| `legacy` (default) | The existing decision applies. Sync may write a roster. The hook skips roster evaluation. |
| `shadow` | Evaluate both inputs and record the comparison. The legacy decision applies. |
| `roster` | Reserved for a separate promotion. The CLI rejects it and the hook treats a stored value as invalid, using legacy policy. |

Once the endpoint is live and the observation has been authorized, enable `shadow` for at least 48 hours. Each comparison records its field (`caller_role` or `chief_footer`), timestamp, and legacy, roster, and live outcomes. Records contain neither message bodies nor footer contents. `awb status --json` reports agreements, disagreements, and unavailable comparisons by field, lane, and roster generation. Historical rows without a field are included under `unclassified`. For `chief_footer`, the legacy and roster columns compare the footer admission predicate using each identity source. The live column records whether the footer check lets the call proceed. With advisory footer checks, it is true even when the predicate fails. A send blocked earlier by the Worker queue check has no `chief_footer` row. Subsequent routing and delivery checks still apply.

The local evidence log stops accepting records just below 10 MiB, with room for the last whole record. It keeps the rows already collected, including any older log that exceeded the limit before the cap. Status reads up to the last 10 MiB. Its `roster_shadow.log_byte_coverage` reports the file size, the byte range examined, how many malformed rows it skipped, whether the log is capped, and whether a writer lock was present when checked. The state is `partial` for a cap, a writer lock, a bounded read that skips older bytes, an incomplete line, or a malformed row. The state is `complete` when status examines the whole log and encounters none of those conditions. A missing log or read failure is reported as `missing` or `error`, respectively.

Status reports the observation as `unverified` because it has no independent count of expected comparisons. The human-readable checklist shows the observation in shadow mode or when there is local shadow evidence. A comparison exception, a lock retry that expires, or a failed append can leave no row. A complete byte read after the lock clears still leaves the observation unverified.

To start a new window after a cap, turn off shadow, let in-flight hooks finish, and archive the log. An interrupted writer can leave `roster-shadow.jsonl.lock` behind. After shadow is off and in-flight hooks have finished, remove the empty lock directory before resuming.

On a shared OS account, other lanes can rewrite the local roster and mode files. Treat the files and the comparison log as diagnostics. Before roster authority can be enabled, move the mode and accepted-generation record behind an OS account or administrative boundary independent of the lanes. Protect the roster behind that boundary too, or have the hook verify a snapshot signature against a trusted key held outside lane accounts.

Promotion requires a full 48-hour observation window with independently verified comparison completeness on each affected host and zero unexplained `caller_role` or `chief_footer` disagreements. Reconcile the recorded rows against an independent count of expected comparisons for the same window. Report totals by lane and roster generation, explain each disagreement, and report unavailable comparisons separately for every host. Capped or otherwise partial evidence cannot satisfy the window.

Rehearse an authorized low-risk lane move with `ostrom lane move`, then sync each affected host and confirm the expected change in shadow owner resolution. Before promotion, record an end-to-end acceptance run of a real lane move where Ostrom moves the lane, each affected host syncs, and the hook accepts the new owner thread and denies the old one. Record the rollback to legacy. The rehearsal and acceptance run need their own authorization.

Before activation, agree on a staleness policy for live roster decisions. Set a maximum accepted age and fallback behavior, or document why an older roster is safe. Promotion also requires a valid local roster, passing hosted CI for the acceptance cases below, a separate implementation review, architecture review, and Chief of Staff approval for activation. End shadow collection with `awb mode legacy` and retain the roster, generated enrolments, and comparison records.

## Acceptance cases for the implementation PR

- Validate and publish a complete snapshot as mode `0600` by atomic rename. Generate enrolments from active lanes matching the local host and harness. Reject duplicate active ownership for the same `(env, thread)`. Any native Codex session ID needed for enrolment comes from local state.
- Preserve the last-good generated files on fetch, validation, or publication failure, including a response over 40 KB. On a `304` with a valid local copy, record successful sync without replacing the roster. Show stale sync time and failed attempts in `awb status`. Verify that corrupt local files cannot lower the accepted generation during recovery.
- Verify explicit sync and the lane-move rehearsal's generation report for each host. Install and update can finish without a roster.
- Verify the hook makes no roster network request and performs no freshness check. A valid local roster still cannot enable roster authority during this phase.
- A child T3 thread is classified as Worker even when native worker metadata is absent. A top-level exact owner match is Manager; a title, display-name, old-owner, or wrong-environment match is not.
- Cover direct and deferred sends in Claude, Codex, and Antigravity and cases with both native and T3 Worker signals. Verify that the Worker queue denial takes precedence over routine inbox advice and footer rewrites.
- Verify that malformed snapshots, comparison exceptions, and evidence write failures preserve send decisions, advisory order, and rewrites. Verify concurrent writers respect the cap, retain earlier rows, and report partial byte coverage when capped. Hold the writer lock past the retry deadline below the cap and verify that status still reports the observation as unverified after release.
- Current-owner `re=` references pass correlation. Previous-owner references pass only within 30 days of `moved_at` according to the hook's clock. Check expired records that are still present in the snapshot, along with unrelated, malformed, and not-final references.
- In `legacy`, skip roster evaluation. In `shadow`, report recorded totals, log byte coverage, and unverified observation status while legacy decides. Return to `legacy` with the roster and comparison records intact.

## Not included

This AWB design leaves downstream policy files and schedules, signing-key bindings, and the removal of literal compatibility to later migration steps. The low-risk shadow rehearsal is separate from the final acceptance move.
