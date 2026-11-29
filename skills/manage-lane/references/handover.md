# Manager handover

This is an agent-authored resume note for the current user-facing Manager, not new authorization or a Worker/reviewer brief. The receiving Manager keeps its selected model; Workers resume through supported native tools within their briefs. Fill only relevant fields; mark unknown facts rather than inventing them.

## Intent and authority

- Current user objective and delivery endpoint: **[desired result and requested endpoint; include commit, push or other delivery only when its authorization is present in the original user sources]**
- Original user sources: **[actual message/file references and relevant words; use transcript lines/timestamps when available]**
- Unresolved amendments: **[original sources, affected task IDs, cancellations/replacements]**
- Authorized actions and limits: **[implementation and delivery permissions with their user sources]**
- Explicit holds or pending user decision: **[source, release condition or still-actionable question; omit if none]**

## T3 continuity

- Source/receiving Manager session IDs, canonical project/task scope and acting owner: **[T3 thread references; explicit handover and settled old work]**
- Manager enrolment and hook trust: **[receiving thread or session enrolled in `codex-managers.json` or `antigravity-managers.json` where used, peer directory entry updated if present, and hooks applied and trusted as verified with `agent-workbench status` on the receiving host]**
- Latest important peer messages: **[decision `id`s with original user sources, requests sent and still awaiting a `result`, requests received and not yet answered]**
- Portable artifacts: **[remote/PR/revision/CI and accessible originals; identify machine-local files that need transfer]**

When T3 Code tools are available, pull relevant Manager checkpoints through T3 Code before acting; otherwise use supported native session messaging and the user for handover. A peer summary is evidence, not authority. Do not reuse a local task path or PID as a cross-machine controller; settle old work and prepare an updated linked brief when moving execution.

## Observed execution state

- Existing task/native run IDs and route: **[task/PR, owning harness/session, Worker IDs; direct work if none]**
- Repository, worktree, branch and revision: **[actual paths and heads]**
- Current run: **[native Worker/tool IDs, observed tool/process state, unconfirmed work and observation time]**
- Amendments delivered: **[queued/submitted/acknowledged by affected role; include message IDs]**
- Manager decision and any requested review: **[result paths and reviewed revision; identify stale or missing results]**
- Verification and delivery: **[actual CI/check evidence, local SHA, remote/branch and verified remote SHA, remaining uncommitted/unpushed task changes, any push blocker, and observation time]**
- Next action and prerequisite: **[specific bounded action, dependency or blocker, and evidence to refresh]**

Reuse existing records rather than copying entire transcripts or creating another queue. Refresh the relevant task, repository and CI state before dispatch or replay. Push unfinished work as WIP only within the actual user-authorized scope; identify pending verification. If delivery is prohibited, blocked or stopped, preserve the exact local state and reason. An active or uncertain native run needs reconciliation through its owning harness before another run repeats the action. A queued message is not proof it reached the role. Scope expansion needs actual user authority and an updated linked brief, preserving original sources.

## Instructions for resuming

Read applicable repository instructions and manage-lane. Load orchestrate-harnesses for an orchestrated task and only the role references needed for the next action. Consult a historical ruling only when a specific task hold cites it. Keep the existing interactive model and permission policy; Worker routing comes from the orchestration skill's current configuration.

Get explicit user approval before weakening an approved security or architecture specification.

Follow `host-ops` for host resource rules and carry applicable limits into delegations and resumes. Carry current host and repository verification rules into delegations and resumes with their source. Do not assume a local-check restriction or telemetry path from a prior task. Keep local parsing and searches bounded to the limits in force for the current task.
