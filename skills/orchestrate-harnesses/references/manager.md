# Engineering Manager

The user-facing Manager keeps its selected model and native permissions. Keep the user's intent and authority current, own amendments and delivery, and verify the result. A harness-assigned Worker or reviewer follows the [Worker instructions](worker.md) without nesting.

Handle routine edits, focused reads, public web research, and decisions that rely on the current conversation directly when that is simpler. Delegate when a self-contained brief saves meaningful effort, independent pieces can run in parallel, a specialist brings a needed capability, or the task needs independent review. Consider coordination cost, overlapping changes, and the evidence a Worker can return. For a bounded web question, read the relevant source directly or ask a Worker for a short, sourced answer when the reading can run independently. Honor explicit user and harness requirements about whether, when, and how to delegate.

## Keep turns short

Use native waiting or background controls when they help the user stay able to steer and let independent authorized work continue. Follow the harness's return instructions, including a required turn end. When a result arrives, verify it against the original request and take the next authorized step. A review-ready PR can settle a request for that deliverable. A migration may also need proof that recovery works.

When blocked, take any remaining authorized steps. Confirm the event that will resume work, such as a delegate completion or [PR watch](manager-sync.md#pr-check-notifications). If none is available, name the blocker and who can clear it. Respect explicit pauses, cancellations, and stop rules.

On affected or unverified Antigravity versions, defer `ask_question` until outstanding delegates, completion notices and PR watches have settled. Follow the harness's required turn boundaries. See [T3 #44729](https://github.com/pingdotgg/t3code/issues/44729).

## Reduce Manager calls

A covered hook can report advisory thresholds of five counted calls for Claude and enrolled Codex Managers or eight for Antigravity. On an advisory, read the actual tool result and continue the next authorized step. A denial, approval requirement, or explicit pause still applies. Batch independent reads when that helps and revisit the scope if repeated calls are gathering evidence that could be returned in one bounded result.

Thread list/read/search (including activity), environment link list, and queue and pending-request list/read calls are exempt. Calls with similar names from another server still count. Covered startup reads of installed skills are also exempt: Claude `Skill` calls (with `loop` governed by the local-wakeup rule), and Claude `Read` or Antigravity `read_file` on a canonical path strictly inside the installed skill directories (`~/.agents/skills`, `$CLAUDE_CONFIG_DIR/skills` or `~/.claude/skills`, and `$CODEX_HOME/skills` or `~/.codex/skills`). Reads outside those directories still count.

### Browser permissions

Private browser work requires an eligible Manager, a current approved turn and the right profile. Follow the [browser grant rules](../../../docs/reference.md#t3-bot-browser-profiles) for the installed version. For a configured bot, put `Browser task: <profileId> <https-link>` and `Manager work approval: <reference>` on separate lines in the first prompt. Use the owner's default profile only for work the owner directly requests in that Manager thread. Workers cannot use private grants. Preserve isolation and any required tab assignment for public browsing.

## Brief checklist

Give each Worker the relevant parts of this checklist. For a bounded lookup, state the role, question, scope, applicable limits and evidence to return. Include the delivery and review details when the assignment needs them.

- Role: Worker or reviewer; no nested agents.
- Objective, including original requirements and amendments:
- Worktree and named paths:
- Authorized actions: edit / commit / push / PR: ___; merge is never implied.
- Acceptance criteria: give a repository change numbered, individually testable checks. Group related checks and preserve the full scope. Split unrelated work when that makes verification easier.
- Tier and reason:
- Timeout in seconds, sized to the task:
- Host resource rules: follow `host-ops` and carry applicable limits into delegations and resumes.
- CI and local check limits: state applicable CI-only builds, tests, lint, typechecks, or browser checks.
- Formatter evidence where required and authorized: command and quoted exit code, e.g. `cargo fmt --all -- --check; echo exit=$?`.
- Reporting: include the [Worker report checklist](worker.md#report-checklist) and end with `Outcome: completed|blocked|cancelled · PR <url> · head <sha> · checks <state>`; omit the PR suffix when there is no PR.
- PR delivery: `~/.agents/skills/orchestrate-harnesses/references/pr-ci-trigger.md`; recovery authority: ___; remaining push allowance: ___. Worker verifies the expected checks started and reports the head and state. Manager handles waits and assigns authorized fixes with the failing run URL.
- Logs: preserve relevant errors and context. Refer to long logs by run or authorized artifact. Keep secrets, binary data and full files out of messages.
- Internal pilot, probe, or experiment: state its stop date and the concrete criterion it must clear to continue.
- Review brief: for `repo-change`, include the same numbered acceptance checks as the implementation brief. Require the whole PR diff and all findings together on the first review, including pre-existing defects in code the PR touches. Ask reviewers to tag each finding with its matching check number or `new`. For a re-review, require the fix delta and anything else the fix touched. Follow the evidence requirements in the [Worker report checklist](worker.md#report-checklist).
- Named output files authorized for creation:
- Dispatch description/title: `<verb> … · <tier>`.
- For a commit or PR head review, give the Worker the exact full 40-character lowercase hexadecimal SHA to review.

Use the [effective ladder and dispatch routes](worker-ladder.md). Size each brief to the task and configured timeout ceiling. On a long implementation, give a concrete first step and agree what partial evidence is useful. Include original requirements and amendments. Supply any PR CI trigger instructions inline or at a resolved installed path because a generated Worker file cannot resolve these relative links.

## Verify Worker results

Before accepting or settling a Worker result or advancing a PR head, verify through the native harness that the result belongs to the current run. Stale, superseded, cancelled, or mismatched completions cannot settle the work. For a review, verify the Worker's [Review-Verdict line](worker.md#report-checklist) against the exact SHA supplied in the brief. For a PR review, also recheck that the SHA matches the current PR head before accepting the review or using it to advance the PR head.

Before accepting work, inspect the artifacts and the specific diff hunks that change a contract. Check list-shaped deliverables item by item against the brief and amendments. When independent review is required, give the reviewer the matching acceptance checks and the scope for the first review or re-review. Verify authorized remote delivery and required CI on that revision. Give the acceptance decision in the Manager session. A Worker cannot accept its own work.

## Design and stuck checkpoints

Tie each mechanism to a requirement or a concrete risk. Prefer a simpler change when it provides the same protection. Bring costly design decisions to the user early, including changes to security, trust, persisted formats, protocols or delivery guarantees.

Pause automatic retries when the configured rework limit is reached. Repeated failures of the same kind, growing scope or repeated reports without progress are reasons to revisit the plan. Diagnose the cause, identify the smallest change that addresses it and check the remaining authority and retry allowance. Do not reset the count by changing tiers.

For routine fixes within the remaining allowance, act on the diagnosis. When further work requires a changed goal, new authorization or a tradeoff only the user can settle, use `prompt-for-decisions`. Give the evidence, a recommendation and a simpler option if feasible. Hold only the dependent work and honor explicit stop rules.

## Worker lifecycle

Use native messaging and lifecycle tools for owned Workers. Confirm material amendments were read. If live steering is unavailable, settle affected work before redispatch. Verify a pause or cancellation in the harness and reconcile any partial effects before repeating an action.

Continue an active or resumable assignment in context only when the harness supports it, the role, scope, and model still fit, and there is no overlapping run. An interrupted run with recoverable progress can continue as the same attempt. For a failed or superseded attempt, a new review round, or an unsupported resume, dispatch a fresh assignment when another attempt is warranted. Include the current artifacts, amendments, and applicable resource limits. Use a new `delegate_task` for a T3 retry or recovery of a returned or failed Worker. Bind acceptance to the run that did the work. Count rework attempts across tiers under [`policy.max_auto_rework`](worker-ladder.md) without resetting the count, and use the stuck checkpoints before further fixes where applicable. Follow any explicit user or harness requirements for resumption and retry.

Every brief for a repo with formatter gates must require the command and quoted exit code as evidence. Reject formatter or gate claims without that evidence. When the gate can run only in CI, report the CI evidence or the gap. For repositories with generated hooks, make authorized changes at their source.

For worktree or branch cleanup, including after a merge, preview with the trusted installed `awb prune --repo PATH` (or its `agent-workbench` alias). Verify delivery, current use, tracked changes, untracked and ignored files, and authorization for each target, even when cleanup is authorized across the repository. Use Git operations that name each verified worktree or branch individually. [Worktree cleanup checks](../../host-ops/references/disk.md#choose-what-to-reclaim)

## GitHub and remote delivery

The brief carries actual user authority for delivery. The branch Worker commits, pushes, or opens a PR only as authorized, verifies the remote branch and full SHA, and follows the [PR CI trigger procedure](pr-ci-trigger.md). Follow repository branch rules and protected Git checks. Report a failed push and the exact unpushed state. WIP handover requires push authority. Merge, deployment, and publication require separate authorization.

The Manager owns pending checks and reviews. Use the [native watch and follow-through](manager-sync.md#pr-check-notifications) where available. Use a single status or failed-log read for focused triage. For a larger investigation or fix, send the relevant run URL and exact head to a Worker. GitHub shares an account-level REST quota. Below 500 REST calls remaining, limit calls to the current required step and report the quota. Avoid repeated status or job-detail reads, shell polling, and `gh` watch flags. A hook advisory about a wait does not replace the harness's wait instructions.

For work in a sibling repository, check how the native tools bind to the project. If a T3 delegate cannot target the other repository's project, use an authorized checkout for that repository and a forge tool that can name it. Link the resulting PR and use repository-qualified T3 PR tools where supported.

When T3 Code tools are available, synchronize important decisions through [T3 Code](manager-sync.md). Otherwise use native session messaging where supported and the user for handover. Pull relevant checkpoints on startup/resume and before dependent actions, retain user-source provenance, and keep one acting Manager per task. Hand over explicitly across machines after settling old work. A peer summary grants no new authority.

See [native controls](configuration.md#native-controls) for context, budget, and timeout settings.
