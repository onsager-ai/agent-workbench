# Lane identity in Agent Workbench

**Status:** implementation draft. Legacy remains the default; no live policy or production rollout is enabled by this work.

## Purpose and boundary

Agent Workbench currently stores Manager identity in compiled `workers.json` and in separate Codex and Antigravity enrolment files. A lane move can therefore leave local policy and enrolment pointing at an old thread. This design adds a locally cached roster as the mapping between stable lane IDs and current owner threads.

This is the AWB portion of the migration only. It covers roster sync, install and update integration, hook identity resolution, shadow comparison, and acceptance criteria. Other consumers and policy-file migrations remain later work. This draft does not authorize production activation or deployment.

## Current implementation points

- `skills/workbench-setup/scripts/workbench.mjs`: `Setup.install()` compiles and atomically writes `workers.json`; `Setup.update()` refreshes distributed skills and then launches a fresh install process. Add roster sync to these lifecycle points without weakening existing preflight and transaction behavior.
- `skills/workbench-setup/scripts/cli.mjs` and `workbench.mjs` CLI dispatch: add the `sync` command. There is currently no `awb sync` or `awb move` command.
- `skills/orchestrate-harnesses/scripts/worker-context.mjs`: reads local T3 state and exposes `topLevelT3Thread()` and `t3WorkerTier()`. Use this local lineage evidence; the hook must never call the roster service.
- `skills/orchestrate-harnesses/scripts/policy-hook.mjs`: `codexManagerEnrolment()`, `antigravityManager()`, `readInboxPolicy()`, `targetsInbox()`, `chiefInboxAdmits()`, and the send path currently depend on enrolment or literal thread values. Keep the current rule evaluation and first-denial ordering intact while adding roster-based resolution.
- `skills/workbench-setup/scripts/policy-resolver.mjs` and `typed-rules.mjs`: these resolve and evaluate policy rules. The roster supplies identity facts to the existing adapter; it does not introduce a second policy compiler or alter rule precedence.
- Existing behavioral coverage is concentrated in `tests/policy-hook.test.mjs`, `tests/workbench-setup.test.mjs`, `tests/denial-metadata.test.mjs`, and `.github/validate.mjs`.

## Proposed roster lifecycle

`awb sync` fetches `/v1/roster/snapshot` and validates the complete `ostrom-roster/v1` snapshot and its derived outputs before publishing any of them. It writes `~/.local/state/agent-workbench/roster.json` as mode `0600` using a temporary file in the same directory followed by atomic rename. The generated file identifies itself as managed by AWB. AWB preserves the last good roster and enrolment files if transport, validation, or publication fails.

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

Derive roster enrolments from active lanes whose `env` exactly matches the local T3 `userdata/environment-id`, then split by `harness`. The roster `host` label is informational for AWB enrolment; do not infer it from the machine hostname or require it to be unique. Parked lanes and lanes without a matching harness are excluded. If matching lanes have multiple `host` labels, sync still succeeds and `awb status` reports a warning. Use T3 threads for Codex enrolment; resolve native Codex session IDs from local harness or orchestrator state only if a consumer requires them. Write generated projections separately from live legacy enrolment files so `legacy` and `shadow` keep their existing inputs. Switching the authoritative identity decision is part of promotion to `roster`.

`awb install` invokes sync, and `awb update` inherits it through its fresh install process. Show sync failures and preserve the last good copy. First-time install can finish without a roster in `legacy` or `shadow`, where legacy authorizes calls. After Ostrom completes an authorized lane move, run `awb sync` on each affected AWB host as the final AWB step. Check `awb status` on each host and report its accepted generation and any environment host-label warning. Do not change Ostrom as part of this AWB step.

The hook uses only the local file for roster data. In `roster` mode, a missing or unusable roster fails Chief checks closed. Routine sends continue through the existing policy checks.

## Hook identity and Chief checks

Resolve caller role from lineage before considering lane ownership:

1. A T3 thread with a parent is a Worker, regardless of whether the harness also supplies a native `agent_id` or equivalent marker.
2. A Manager is recognized only when the caller has no parent and its exact T3 environment and thread match the current owner of an active lane in the local roster.
3. A native Worker marker remains an additional Worker signal. It cannot promote a child or an unmatched top-level thread to Manager.
4. Do not resolve a role from display names, thread titles, paths, or inferred model tiers.

Apply the same order to Claude, Codex, and Antigravity paths, including Claude's native and deferred send envelopes. Preserve the current first denial when more than one rule could reject a send. In particular, a deferred wrapper must not bypass Worker send-mode checks, inbox routine-message checks, or Chief admission checks.

Resolve policy references to lane IDs through the snapshot at evaluation time. In `roster` mode, thread literals remain accepted until the final migration step. Literal compatibility never supplies Chief authority when the local roster is unusable.

For Chief-directed messages, match the explicit top-level target environment and thread against the current active Chief owner. Correlate `WB_MSG re=` with the current owner's message-reference prefix or an eligible previous owner's prefix. The server supplies the five most recent records at most. At evaluation time, the hook compares each `moved_at` with the local clock and accepts previous records from the past 30 days for reference correlation only. Keep the existing allowed message kinds, footer requirements, ETA rules, and denial ordering. Routine messages continue to follow existing routing rules.

## Shadow rollout, promotion, and rollback

Keep one setting in AWB state and report it in `awb status`:

| Mode | Policy decision |
| --- | --- |
| `legacy` (default) | The existing decision applies. Sync may write a roster. The hook skips roster evaluation. |
| `shadow` | Evaluate both inputs and record the comparison. The legacy decision applies. |
| `roster` | The roster decision applies. Accept thread literals through step 7 of the migration. |

After the endpoint is live, enable `shadow` for at least 48 hours. Count each comparison as an agreement or disagreement, grouped by lane and roster generation. Record each disagreement with its timestamp and the legacy, roster, and live outcomes. Leave message bodies out of the records. Report unavailable comparisons separately so an absent or unusable roster cannot appear as agreement.

The evidence for promotion includes the observation window, number of decisions compared, agreements and disagreements per lane and generation, and the disposition of each disagreement. During the window, rehearse an authorized move of a low-risk lane using `ostrom lane move`, with no repository file edits. Check that each host accepts the new generation after sync and that shadow captures the expected change in owner resolution while legacy still decides. The rehearsal is proposed here and needs its own move authorization.

Promotion to `roster` requires a valid local roster, a completed comparison window, passing hosted CI for the acceptance cases below, review at the architecture gate, and Chief of Staff approval for activation. Roll back by setting the mode to `legacy` or `shadow`. Keep the roster and generated files on disk.

## Acceptance cases for the implementation PR

- Validate and publish a complete snapshot as mode `0600` by atomic rename. Generate enrolments from active lanes matching the local host and harness. Reject duplicate active ownership for the same `(env, thread)`. Any native Codex session ID needed for enrolment comes from local state.
- Preserve the last-good generated files on fetch, validation, or publication failure, including a response over 40 KB. On a `304` with a valid local copy, record successful sync without replacing the roster. Show stale sync time and failed attempts in `awb status`.
- Verify install and update invoke sync, and the lane-move rehearsal reports every host's generation. First-time install can finish without a roster in `legacy` or `shadow`.
- Verify the hook makes no roster network request and performs no freshness check. Promotion to `roster` rejects missing or corrupt local data. If the roster becomes unusable while `roster` is active, Chief checks fail closed and unrelated routine policy checks continue.
- A child T3 thread is classified as Worker even when native worker metadata is absent. A top-level exact owner match is Manager; a title, display-name, old-owner, or wrong-environment match is not.
- Cover Claude native and deferred send envelopes, Codex and Antigravity, and cases with both native and T3 Worker signals. Assert the first denial reason when multiple rules match so parity is preserved.
- Current-owner `re=` references pass correlation. Previous-owner references pass only within 30 days of `moved_at` according to the hook's clock. Check expired records that are still present in the snapshot, along with unrelated, malformed, and not-final references.
- In `legacy`, skip roster evaluation. In `shadow`, count agreements and disagreements per lane and generation while legacy decides. In `roster`, apply roster results and exercise literal compatibility. Return to `legacy` or `shadow` without deleting the roster.

## Not included

This AWB design leaves downstream policy files and schedules, signing-key bindings, and the removal of literal compatibility to later migration steps. The low-risk shadow rehearsal is separate from the final acceptance move.
