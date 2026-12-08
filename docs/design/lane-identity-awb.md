# Lane identity in Agent Workbench

**Status:** implementation design draft. This document does not change live policy or enable lane-ID resolution.

## Purpose and boundary

Agent Workbench currently stores Manager identity in compiled `workers.json` and in separate Codex and Antigravity enrolment files. A lane move can therefore leave local policy and enrolment pointing at an old thread. This design adds a locally cached roster as the mapping between stable lane IDs and current owner threads.

This is the AWB portion of the migration only. It covers roster sync, install and update integration, hook identity resolution, shadow comparison, and acceptance criteria. Other consumers and policy-file migrations remain later work. No implementation, production activation, deployment, or policy change is part of this draft.

## Current implementation points

- `skills/workbench-setup/scripts/workbench.mjs`: `Setup.install()` compiles and atomically writes `workers.json`; `Setup.update()` refreshes distributed skills and then launches a fresh install process. Add roster sync to these lifecycle points without weakening existing preflight and transaction behavior.
- `skills/workbench-setup/scripts/cli.mjs` and `workbench.mjs` CLI dispatch: add the `sync` command. There is currently no `awb sync` or `awb move` command.
- `skills/orchestrate-harnesses/scripts/worker-context.mjs`: reads local T3 state and exposes `topLevelT3Thread()` and `t3WorkerTier()`. Use this local lineage evidence; the hook must never call the roster service.
- `skills/orchestrate-harnesses/scripts/policy-hook.mjs`: `codexManagerEnrolment()`, `antigravityManager()`, `readInboxPolicy()`, `targetsInbox()`, `chiefInboxAdmits()`, and the send path currently depend on enrolment or literal thread values. Keep the current rule evaluation and first-denial ordering intact while adding roster-based resolution.
- `skills/workbench-setup/scripts/policy-resolver.mjs` and `typed-rules.mjs`: these resolve and evaluate policy rules. The roster supplies identity facts to the existing adapter; it does not introduce a second policy compiler or alter rule precedence.
- Existing behavioral coverage is concentrated in `tests/policy-hook.test.mjs`, `tests/workbench-setup.test.mjs`, `tests/denial-metadata.test.mjs`, and `.github/validate.mjs`.

## Proposed roster lifecycle

`awb sync` fetches the published `ostrom-roster/v1` snapshot and validates the entire document before writing any generated file. It writes `~/.local/state/agent-workbench/roster.json` as mode `0600` using a temporary file in the same directory followed by atomic rename. A failed fetch, parse, schema check, or derived-file validation leaves the last good roster and enrolment files intact and returns a failure status. The roster is generated data and must not be hand-edited.

The provisional snapshot contains top-level `as_of`, `generated_at`, and `generation` values plus lane records with `id`, `name`, `state`, `role`, `host`, `env`, `thread`, `harness`, `previous_threads`, `paths`, and `repos`. This is a field inventory, not a finalized JSON schema; unresolved details are listed below.

Validation must reject an unsupported schema, missing required top-level or lane fields, invalid field types, malformed timestamps or generation values, duplicate lane IDs, and invalid lane records. It must validate all lanes before publishing any result. Exact enum values, nullability, host identifiers, and generation semantics remain open questions below; validation must follow the final contract rather than guess those values.

On successful sync, derive both `codex-managers.json` and `antigravity-managers.json` from lane records using the current host and the record's `harness`. The files must be written only after the snapshot and each derived output pass validation. Derivation must not enroll lanes assigned to another host or harness. `awb status` should report whether a roster is missing, invalid, or more than 24 hours stale according to the agreed timestamp rule. A failed sync preserves the last good data; a missing or corrupt roster is reported and is never silently replaced with partial data.

`awb install` performs sync as part of installation, and `awb update` inherits it through its fresh install process. A sync failure must not truncate an existing roster. Install/update must report the failure and preserve the last good roster; whether a first-time install may finish with no roster is an open contract question because Chief checks require fail-closed behavior after cut-over. A lane move is performed by the roster owner; after the move, the move procedure runs `awb sync` on each host as its final AWB step and reports each host's accepted generation. It does not edit policy by display name or thread literal.

The hook reads only the local roster. It performs no network I/O to the roster service, so routine sends do not depend on that service being available. If the snapshot is missing or unusable after the eventual cut-over, Chief-specific authorization checks fail closed: no sender is assumed to be Chief. Other sends continue through the existing policy checks.

## Hook identity and Chief checks

Resolve caller role from lineage before considering lane ownership:

1. A T3 thread with a parent is a Worker, regardless of whether the harness also supplies a native `agent_id` or equivalent marker.
2. A Manager is recognized only when the caller has no parent and its exact T3 environment and thread match the current owner record for a lane in the local roster.
3. A native Worker marker remains an additional Worker signal. It cannot promote a child or an unmatched top-level thread to Manager.
4. Do not resolve a role from display names, thread titles, paths, or inferred model tiers.

Apply the same order to Claude, Codex, and Antigravity paths, including Claude's native and deferred send envelopes. Preserve the current first denial when more than one rule could reject a send. In particular, a deferred wrapper must not bypass Worker send-mode checks, inbox routine-message checks, or Chief admission checks.

Resolve policy references to lane IDs through the snapshot at evaluation time. During the compatibility period, a literal thread reference remains accepted. Log every disagreement between the legacy literal result and the roster-derived result in shadow mode; do not let the shadow result change the live decision.

For Chief-directed messages, match the explicit top-level target environment and thread against the current Chief owner. Correlate `WB_MSG re=` with the current owner's message-reference prefix or an eligible previous owner recorded in the roster within 30 days. A previous owner qualifies only for reference correlation; it is not a current Manager. Keep the existing allowed message kinds, footer requirements, ETA rules, and denial ordering. Routine messages continue to follow existing routing rules.

## Shadow rollout, promotion, and rollback

1. After the roster endpoint is live, run the proposed AWB resolver in shadow mode while all live policy decisions continue to use the existing literal-based behavior. Shadow mode records each disagreement, its time, lane, generation, legacy result, roster result, and final live result in local state; it does not include message bodies.
2. Observe for at least 48 hours. Review the disagreement log and the existing hook denial records. Promotion evidence must include the observation window, snapshot generations seen, expected and unexpected disagreements, their disposition, and confirmation that the acceptance cases below pass in GitHub-hosted CI.
3. No production activation or deployment is allowed until the endpoint is live and at least 48 hours of shadow evidence have been reviewed. Promote only after every disagreement is explained. If the endpoint is not live, the window is incomplete, or evidence is unresolved, keep legacy behavior. This design does not authorize activation or deployment.
4. Keep rollback reversible: restore legacy resolution as the live decision source, retain the last good roster for diagnosis, and leave normal send checks in place. A sync failure alone never removes or overwrites the last good snapshot.

## Acceptance cases for the implementation PR

- Valid snapshot is fully validated, stored as mode `0600`, atomically renamed, and used to generate host- and harness-matched Codex and Antigravity enrolment files.
- Invalid, truncated, unsupported, or partially invalid snapshot changes none of the last-good generated files. A failed network request has the same preservation behavior.
- Install and update invoke sync at the specified lifecycle point; sync errors are visible. Running the lane-move procedure syncs each host and reports its generation.
- Hook execution performs no roster network request. Missing or corrupt local data does not block unrelated routine sends; after cut-over it fails Chief-specific checks closed.
- A child T3 thread is classified as Worker even when native worker metadata is absent. A top-level exact owner match is Manager; a title, display-name, old-owner, or wrong-environment match is not.
- Cover Claude native and deferred send envelopes, Codex and Antigravity, and cases with both native and T3 Worker signals. Assert the first denial reason when multiple rules match so parity is preserved.
- Current-owner and eligible 30-day previous-owner `re=` references pass correlation. Unrelated, malformed, expired, and not-final references fail under the existing Chief rules.
- During shadow mode, every legacy/roster disagreement is recorded and the live decision remains legacy. After rollback, legacy decisions resume while the roster remains available for diagnosis.

## Contract questions for the roster owners

Resolve these before implementation; they are intentionally not assigned guessed semantics here:

- What are the exact types, required/optional status, and allowed values for `state`, `role`, `host`, `env`, `harness`, `paths`, and `repos`? Which fields may be null?
- Is `generation` a monotonically increasing integer or an opaque token? What exact time format and timezone apply to `as_of` and `generated_at`?
- The hook is offline. Does “24 hours stale” mean current time minus snapshot `as_of`, with `awb status` checking the endpoint during sync, or a different comparison? How should clock skew be handled?
- What is the exact shape and timestamp representation of `previous_threads`, and how does it identify the 30-day eligibility boundary?
- How should snapshots represent Codex native session enrolments? The proposed lane record includes a T3 thread, while the current Codex file can also contain native session IDs.
- Should inactive or parked lanes be emitted into generated enrolment files, or only currently active Manager lanes? What state value defines eligibility?
- Can one thread own multiple lanes or use more than one harness on the same host? If not, which uniqueness rules does the endpoint guarantee?
- Which endpoint authentication, response-size, timeout, and cache-control requirements apply to `awb sync`?

## Not included

This AWB design does not migrate policy files or schedules to lane IDs, edit downstream consumers, change signing-key bindings, remove literal compatibility, or perform a first real lane move. Those belong to later migration steps with their own reviews and rollout evidence.
