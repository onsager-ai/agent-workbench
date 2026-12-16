# Configurable policy rules

A denial-log audit on one installation found that roughly a third of the
verified sample were false positives. Most denials still need a code change to
correct. Put their decisions in `policy.rules` so a user or team can adjust an
overbroad rule in config. Keep a fixed floor for operations that can overwrite
shared history, change policy or credentials, or give a read-only Worker write
access.

## Facts and decisions

A rule has an `id`, `action`, `when`, `decide` and `reason`. Extend the
existing engine's per-action fact schemas. For example, `shell.exec` can
expose `host`, `role`, `enrolled`, `currentTurnApproved`, `mutating`,
`githubRead`, `protectedPath` and `checkpointForm`. `file.write` can expose
`workerAccess`, `memoryPath` and `protectedPath`. `inbox.send` already has
typed facts for the destination, intake, message kind and send mode.

Keep AND across fields and equality or finite enum membership within a field.
When several predicates share an ID, allow a list of alternative conjunctions
under `when`. Each migrated family uses only the alternatives it needs.
Condition value lists are bounded by the fact's enum. Config accepts no regex,
code or raw-command patterns. Shell parsing, role and approval verification,
path resolution, and browser URL prefix matching stay in code. The classifier
emits facts like a standalone GitHub read or an identifiable protected write
target. The decision about those facts becomes data. Existing action-specific
lists such as browser URLs continue through their own validation.
[Typed schemas and evaluation](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/typed-rules.mjs#L1-L60)
[Shell classification](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2375-L2485)

Distinguish an unavailable fact from false. When a missing fact could change
whether an override applies, use the shipped behavior for the check. Evaluate
stateful facts after the existing operation supplies an outcome. A policy
`allow` clears the matching restriction and continues through the hook and the
harness's permission flow. A required update, sender identity or audit receipt
has to exist for a dependent operation. An `ask` needs an adapter that can
deliver and enforce a human prompt. Where prompt delivery is unproven, enforce
`deny` and report why.
[Missing facts and adapter effects](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/typed-rules.mjs#L210-L263)
[Current hook adapter](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2573-L2597)

## Denial inventory

All 51 named IDs below currently produce denials. Actions and facts are
proposed. **Input** means available from a hook event or local parsing before
evaluation. **Lookup** means obtainable before evaluation but potentially
unavailable. **Result** means available after the operation is attempted and
before its decision is emitted.

| Hook rule ID | Proposed action and facts | Available when | Floor |
| --- | --- | --- | --- |
| `read-only-worker` | `shell.exec`, `file.write`, `share.transfer`, `task.manage`: Worker access, mutation or transfer class | Input + lookup | Yes |
| `ostrom-checkpoint` | `shell.exec`: checkpoint mention, standalone form, help, conflicting command fields, role, enrolment and current turn | Input + lookup | No |
| `ostrom-connect` | `shell.exec`: classified unsupported connection form | Input | No |
| `codex-shell-approval` | `shell.exec`: enrolled Codex Manager, turn approval and standalone command class, including read, bookkeeping, share and dispatch | Input + lookup | No |
| `manager-shell-write` | `shell.exec`: Manager, approval, shell mutation class, memory redirects and recognized exceptions | Input + lookup | No |
| `manager-edit` | `file.write`, `task.manage`: Manager, approval, edit/patch/state write and memory destination | Input + lookup | No |
| `manager-work-limit` | `tool.call`: Manager, approval, counted/exempt call class, escalation exception and updated turn count | Result | No |
| `manager-turn-reset` | `turn.start`: turn changed and reset failed | Result | No |
| `manager-turn-update` | `tool.call`: counted call and applicable state update failed | Result | No |
| `protected-branch` | `shell.exec`: parsed Git operation, current branch, effective directory and push source/destination | Input + lookup | Push via `protected-branch-push` |
| `exception-state` | `file.write`, `shell.exec`, `share.transfer`: exception config or claims as write target | Input + lookup | Yes |
| `one-shot-state` | `file.write`, `shell.exec`, `share.transfer`: installed bundle, registry or claims as write target and current caller restrictions | Input + lookup | Yes, expand caller coverage first |
| `one-shot-job` | `job.run`: standalone foreground call, eligible Worker and valid registration, host, parent and expiry | Input + lookup | No |
| `manager-share-path` | `share.transfer`: platform, standalone form, caller role, staging and destination state, and credential source identity | Input + lookup | No. Protected download targets have fixed write rules |
| `github-polling` | `shell.exec`: parsed GitHub blocking wait or polling form | Input | No |
| `sleep-loop` | `shell.exec`: loop and sleep tokens, including the full-text classifier | Input | No |
| `ci-download` | `shell.exec`: Manager and GitHub artifact download | Input | No |
| `worker-sandbox` | `worker.dispatch` from shell: unsafe sandbox or approval flags | Input | No. Native read-only enforcement still applies |
| `inherited-model` | `worker.dispatch`: absent or ambiguous model, named agent resolution, and shell dispatch parse and directory certainty | Input + lookup | No |
| `model-override` | `worker.dispatch`: explicit model on a named native agent | Input | No |
| `delegation-model` | `worker.dispatch`: required target model missing or blank | Input | No |
| `delegation-tier` | `worker.dispatch`: model and provider fail tier selection | Input + lookup | No |
| `delegation-isolation` | `worker.dispatch`: isolation outside the selected tier's allowed set | Input + lookup | No |
| `worker-effort` | `worker.dispatch`: tier minimum, requested effort and whether the adapter can supply a missing value | Input + lookup | No |
| `worker-config` | `worker.dispatch`: applicable Worker config could not be loaded or resolved | Lookup result | No |
| `dispatch-approval` | `worker.dispatch`: model or ladder level requires approval and the brief lacks its reference | Input + lookup | No |
| `native-subagent` | `worker.dispatch` or `task.manage`: Antigravity native subagent tool | Input | No |
| `thread-launch` | `thread.write`: launch/batch/model change, caller role, target IDs, model allowlist and approval | Input + lookup | No |
| `thread-observation` | `thread.read`: list/read operation, limits, status/project/title filters and subagent scope | Input + lookup | No |
| `schedule`, `schedule-authority` | `schedule.write`: optional preferences and metadata for Manager scheduling | Input + lookup | No |
| `worker-automation` | `schedule.write`, `shell.exec`: block Worker and unknown schedule changes and wakeups, with a pause-only form. `pr.watch`: record Worker calls as advice | Input + lookup | No |
| `schedule-scope` | `schedule.write`: require a time-based T3 task with a verified destination and stored project and thread binding | Input + lookup | No |
| `schedule-duplicate` | `schedule.write`: find an existing create key or enabled equivalent in the same thread | Input + lookup | No |
| `schedule-loop`, `schedule-overlap` | `schedule.write`: block scheduling from a scheduled turn and manual runs of a task with an unfinished occurrence | Lookup result | No |
| `pr-watch-target` | `pr.watch`: repository and PR, URL or explicit thread target | Input | No |
| `pr-watch-status` | `pr.watch`: local GitHub target, watch kind and observed closed/draft/conflicting state | Input + lookup | No |
| `worker-environment-link` | `environment.write`: link/unlink and verified caller role | Input + lookup | No |
| `worker-secret` | `secret.request`: request operation and caller role | Input + lookup | No |
| `antigravity-ask-question` | `question.ask`: enrolled Antigravity Manager and active background delegation or PR watch | Input + lookup | No |
| `browser-manager` | `browser.use`: caller role, valid turn and browser eligibility | Input + lookup | No |
| `browser-profile` | `browser.use`: selected bot profile exists and is configured | Input + lookup | No |
| `browser-grant` | `browser.use`: approved turn and grant for selected profile | Input + lookup | No |
| `browser-evaluate` | `browser.use`: script evaluation in a bot profile | Input + lookup | No |
| `browser-tab` | `browser.use`: bot open with existing tab reuse or target fields | Input + lookup | No |
| `browser-url` | `browser.use`: bot open/navigation and HTTPS URL prefix match | Input + lookup | No |
| `browser-profile-switch` | `browser.use`: existing bot profile differs from the selected profile | Input + lookup | No |
| `browser-state` | `browser.use`: bot profile update failed or session changed | Result | No |
| `deferred-send-input` | `inbox.send`: deferred wrapper, argument shape, enrolment and valid mode | Input + lookup | No |
| `chief-routing` | `inbox.send`: destination, verified caller, enrolled role, configured sender and eligible failover | Input + lookup | No |
| `chief-routing-failover` | `inbox.send`: eligible failover and required audit append failed | Result | No |
| `worker-send-mode` | `inbox.send`: Worker, Manager/intake destination and non-queue mode | Input + lookup | No |
| `wb-msg-footer` | `inbox.send`: enrolment, footer validity, sender identity and stamp outcome | Input + lookup + result | No |
| `chief-inbox` | `inbox.send`: intake mode, roles, destination, message kind, footer/correlation/ETA, checkpoint availability, send mode and stamp outcome | Input + lookup + result | No |
| `policy-error` | `tool.call`: Antigravity role resolved and policy evaluation threw | Result | No. Floor errors still follow the fixed enforcement path |

Two lifecycle blocks currently have no ID. `UserPromptSubmit` uses the
`manager-turn-reset` family after a failed reset. For `Stop`, propose
`stop-question` with `turn.stop` facts from the stop-hook state and the
question classifier result. Copilot shares the protected Git classifier and
records `operator-rule-controls` when its shell or file checks block local rule
changes. Its malformed-event exit is an adapter error.
[Rule IDs](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L32-L63)
[Browser guards](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1540-L1575)
[Lifecycle blocks](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2667-L2724)
[Shipped inbox rule](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/workers.yml#L30-L38)

## Fixed floor

Ship the floor as typed rows with code-owned IDs and predicates. Reject any
overlay entry that targets them. Check applicable floor rules before accepting
any configurable outcome or early allow. Manager approval and policy
exceptions leave the floor active.

- `protected-branch-push` keeps protected pushes behind the repository's
  merge process. Keep local Git restrictions under `protected-branch`. Preserve
  legacy denial attribution during extraction and show the fixed push ID in
  inspection.
- `force-push` prevents history rewrites on any branch by force-push forms,
  including leases and forced refspecs. This adds coverage beyond the current
  protected-branch check.
- `protected-config-write` prevents agents from changing credentials, trusted
  config inputs, compiled policy or enrolment, and installed hook code,
  registration or trust. Include the repository config and supported legacy
  paths so enforcement uses reviewed policy.
- `exception-state` protects exception config and claims against agents
  granting or recovering their own exceptions.
- `one-shot-state` protects one-shot policy, registry and claims against
  self-authorization and replay. Expand protection to Manager writes before
  allowing overlays to loosen rules.
- `read-only-worker` keeps a review or research assignment from granting
  write access. Correct false positives by improving read/write facts. Fixed
  checks use authenticated assignment data protected from agent changes.

Today the generated Worker bundle lists the selected team file and fragment
directory. The hook checks identifiable targets from native edits, patches,
shell mutations and share downloads using lexical and resolved paths and
ancestor checks where applicable. Exception writes are blocked for all
callers on those routes. The one-shot and bundle guard is generally
Worker-scoped, and share downloads check protected targets separately. The
current list does not cover all v3 config, credentials or hook-trust paths.
Codex maintains trust for the installed hook entries separately.
[Protected paths and writes](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1958-L2088)
[Bundle path metadata](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/workbench.mjs#L1476-L1550)
[Codex trust](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/workbench.mjs#L2066-L2164)
[Git classification](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L806-L849)

Before loosening ships on a harness, require trusted installation to resolve
the actual paths, including a custom `AWB_HOME`, and protect the sources, their
parents, the compiled bundle and the hook's trust chain. The caller cannot
redirect config resolution, replace a protected file through an alias, change
its own role, or disable the hook. The shell classifier recognizes specific
write forms. Native permissions or sandboxing must enforce the write boundary
for opaque commands and other tool surfaces. Enable loosening only where these
properties hold.

## Composition

Resolve rules by ID in order.

1. **Shipped base** defines the action, predicate, decision and reason. Retain
   the shipped rule set for fallback, including on partial installs.
2. **Team** reads `config.yml` and sorted `config.d/*.yml` as one layer.
   Reject duplicate IDs across those files. **User** then applies
   `~/.awb/config.yml`. Either trusted layer can change `decide` or replace
   the entire `when` on a non-floor rule. Its action is fixed. Omitted fields
   inherit. Narrowing means that the new predicate matches a proper subset of
   fact records for the action. For example, requiring `githubRead: false` on
   a shell rule excludes otherwise matching GitHub reads. Removing a required
   condition can widen it. A narrowed deny has no effect outside its new
   match. Other matching rules still apply.
3. **Profile** applies after user with the existing cwd selection. Recommend
   tightening decisions only so changing cwd cannot grant new authority.
4. **Repository** uses `<repo>/.awb/config.yml` and can only tighten the
   selected profile with `allow < ask < deny`. Existing IDs accept only
   `{id, decide}`. New IDs can add a full typed deny. Keep the canonical
   worktree lookup, bounded reads and symlink checks. Repository rules remain
   observational until enforcement is approved for each action.

The strictest matching row wins at an evaluation point. Preserve the shipped
hook gate order and denial attribution during migration. A relaxed rule
continues through later gates. Replace the old guard at that decision point,
including the existing `chief-inbox` fallback on a routine match. Keep shipped
fallback for unavailable policy or missing facts. Validate before publishing
any overrides. An invalid trusted layer or bundle discards configurable policy
and falls back to
shipped decisions. Reject an invalid repository layer and use at least the
shipped decision, retaining any stricter valid upstream result. Keep the floor
active and report file, location, key and cause without echoing config values.
A missing optional file is an empty layer.
[Single-config layering](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/docs/design/single-config.md)
[Current loader](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/shared-config.mjs#L20-L175)
[Current composition](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/typed-rules.mjs#L172-L208)

## Audit and review

Compare the shipped and effective results on the same facts, reusing lookup
and state-update outcomes. For each rule
whose decision changed, including through a predicate change, log its ID, the
layer responsible and the effective decision in the existing denial JSONL.
Add an `allowed-by-config` record when the final policy outcome clears a
shipped denial. Include the final outcome with changes at earlier gates so an
intermediate allow cannot be mistaken for an allowed call. Keep repository
`would-deny` records as observations. Reuse the validated `call_id` and
`awb_version` metadata from #411, including null where unavailable. Record no
commands, prompts or fact values. If the override audit append fails, use the
shipped decision and surface the error.
[Existing decision log](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1614-L1702)

`awb status` and `awb rules` show active overrides, effective predicates and
decisions, source layers, fixed IDs and rejected config. Distinguish authored
changes awaiting install and intentional overrides from shipped-rule drift.
`awb rules test` uses the same composition and evaluator for the selected cwd.
It takes hypothetical facts, reports decisive omissions, and labels observed
repository results and unsupported approval prompts. Dry runs do not perform
state changes, authorize a call, or emit live audit events.
[Status drift check](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/workbench.mjs#L1620-L1636)
[Existing dry run](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/skills/workbench-setup/scripts/rules-test.mjs#L48-L99)

A Worker can propose a team config change through Git even when the installed
files are protected. Apply the existing policy review requirement to tracked
team config and fragments, including renames. Review the effective match and
decision changes before a relaxation can merge. Install only the reviewed
revision through the trusted update path. The existing decision-record check
checks the PR's metadata. A human still reviews the policy change.
[Policy decision workflow](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/.github/workflows/owner-decisions.yml)

## Migration

Move one family per PR. Start with the false-positive and high-volume rules.

1. Read-only Worker mutation, moving the current denial into the fixed rule.
2. Ostrom checkpoint and connection rules.
3. Codex shell approval.
4. Manager shell writes.
5. Manager native edits.
6. Manager turn state and work limit.
7. Protected Git branch operations.
8. Protected policy paths and exception writes.
9. One-shot jobs and registry writes.
10. Share paths.
11. Shell waits and CI artifact downloads.
12. Worker dispatch, including model, tier, isolation, effort and sandbox.
13. Thread creation, configuration and observation.
14. Schedules and automation.
15. PR watches.
16. Worker environment links and secret requests.
17. Browser policy.
18. Inbox routing, queue modes and footer handling.
19. Question handling and remaining hook lifecycle errors.

Each extraction PR must preserve shipped behavior, including denial IDs and
ordering, allowed paths, input rewrites and adapter outputs. Prove parity with
the existing hook, typed-rule, config and dry-run tests in CI. Use the current
denial log after rollout to detect regressions and revert the affected family
if needed. Add new force-push and complete config/trust protection in separate
reviewed changes before enabling loosening. Hook PRs need Chief of Staff
approval to merge.
[Existing hook tests](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/tests/policy-hook.test.mjs)
[CI matrix](https://github.com/onsager-ai/agent-workbench/blob/7f093cff1f4e59536a8a610bb8cfd3348c665b7b/.github/workflows/ci.yml)

## Open questions for the owner

- **Which harnesses enable loosening first?** Start where native permissions
  protect config, hook trust and read-only assignments. Keep the shipped
  decisions where those protections are unavailable.
- **May profiles loosen rules?** Keep them tightening-only. Put scoped
  relaxations in team or user config.
- **When should repository rules enforce?** Keep observation first and approve
  enforcement per action after checking CI parity and dry-run results.
- **What happens if logging is unavailable?** Keep the shipped decision and
  report the error. This can temporarily restore a false denial.
- **Should local protected-branch operations also be fixed?** Keep them
  configurable with their current shipped denial. Lock protected pushes and
  force pushes.

Optional follow-up: add filters by rule, layer or outcome to the existing
audit stream if its volume makes manual review impractical.
