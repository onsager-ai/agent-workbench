# Organization policy configuration

Agent Workbench (AWB) could let an operator configure how agents work across an organization, with the same configuration engine available to an individual, a repository, or another agent system. The operator would own the organization policy. AWB would provide portable defaults, typed rules, and adapters that turn selected policy into instructions and checks. This is a proposal. The format, authority model, and migration below describe future work.

The v0.3 releases, through v0.3.2, supply the typed rule vocabulary and installed-source comparison. The repository and promotion contract and the CLI typed dry run with provenance are merged on `main` for v0.4. The organization pack model and projections below are proposed. [Policy contract](v0.3-policy-contract.md) · [Repository and promotion contract](https://github.com/onsager-ai/agent-workbench/pull/371) · [Typed dry run](https://github.com/onsager-ai/agent-workbench/pull/379)

## 1. One policy model

Give each declaration a stable, namespaced ID, a source revision and location, a scope, and a disposition. Record the decision reference when a declaration rests on a reviewed decision. The source location identifies the declaration. A decision reference explains authority and intent, with authorization established separately by the operator's trusted configuration.

A **principle** states what to optimize for and usually produces instruction text. A **rule** states what applies in a particular situation. A **policy** groups related declarations under an owner so they can be reviewed and applied together. A **guardrail** defines a boundary that applies even when a downstream default changes. These use the same identifiers, source tracking, and scope matching. Only declarations with enough machine-readable detail enter the rule evaluator.

For machine rules, reuse the typed action, `when`, `decide`, and `reason` fields. A rule has one of three dispositions. **Instruction** gives the agent or reviewer text to follow. **Observe** evaluates the rule and records what would have happened while the existing guard decides. **Enforce** applies an effect along a supported, promoted path. A machine rule can also produce instruction text explaining the decision.

Consider a synthetic organization, Northstar, whose Atlas product requires an operator to create or update schedules.

| ID and source | Scope and typed match | Output |
| --- | --- | --- |
| `northstar.atlas.schedule-owner`, Atlas policy revision and decision record | Product `atlas`, role `worker`. Action `schedule.write`, with `senderRole: worker` and `scheduleOperation: [create, update]`. | `deny`, because schedule creation and updates require the operator. Render the instruction and start in observe mode. Promote to enforce only on paths that prove the required facts and effect. |

Scope selects the applicable declaration. The typed match tests facts about the individual action. Review judgment and evidence that a tool cannot establish can stay manual. An unknown action, fact name, or invalid value is a validation error. A supported fact that is unavailable at evaluation time can yield `unenforced` if it could make the decision stricter. Report the missing fact or effect capability and use the existing guard. The same applies when an adapter cannot prove that an `ask` reaches a human. A required boundary with no equivalent guard needs a manual or external control before it can be treated as covered.

## 2. Scope, precedence, and authority

Preserve v0.4's distributed, personal, and repository composition. A personal declaration can add a rule or tighten an existing ID with the same action and equivalent match. A repository can only tighten an existing rule by ID or reduce its retry limit. The version 1 repository file has one canonical location, `.awb.yml` at the Git worktree root, including linked worktrees. Its bounded loader and restrictions on fields, includes, and exceptions continue to apply. For the v0.4 enforcement path, resolve the root from the session's launch directory, which must be the worktree top level. A subdirectory launch has no repository layer. Retain that snapshot across later tool working-directory changes. An unknown launch root confers no repository scope.

For future packs, match exact IDs in an explicit context of organization, product, repo, team, role, lane, host, and user. The organization supplies its own IDs and mappings through operator-selected sources. For example, product membership comes from a configured repository mapping, repo identity comes from the canonical launch root bound to that mapping, and role or lane comes from trusted launch or adapter state when available. Host and user use operator-bound identities. A selector with multiple fields requires every field to match. An unavailable identity is reported as unknown and cannot activate a relaxation.

Use authority and rule semantics to resolve overlaps:

- Apply public defaults first. Apply the selected organization's declarations within its bound scope. Product, repo, team, role, lane, host, and user selectors can intersect. The source's delegated authority determines which changes it may make within those intersections.
- For typed rules, keep the strictest applicable decision, `deny > ask > allow`. Distinct matching IDs can accumulate restrictions. Retain all matches at the winning strictness. For the same ID, preserve action and match, and reject weakening of a restriction. More selector fields, file order, and an explicit `allow` confer no authority.
- Define which settings are bounded defaults and how to compare their values. An org owner can set a range and delegate permission to choose values within it, including a less strict default. A delegated source can tighten within its scope wherever the setting defines a stricter value. Two authorized assignments to the same default must agree, have an explicitly delegated precedence, or produce a conflict. Narrower selectors win only where that precedence is granted. Report incomparable conflicts without activating the candidate.
- Only the operator or the owner of an explicitly delegated boundary can declare it immutable downstream. Reject downstream removal, rematching, changes to the effect, weaker decisions, and exceptions targeting that guardrail. Lower scopes can add restrictions. An exception for another rule leaves the guardrail in effect. Broadening repository capabilities or extending exception authority would require a separate contract decision and a gated rollout.

For example, a host selector and a product selector can both match an Atlas session. If they assign different values to a bounded default and delegation gives neither precedence, reject the candidate and show both sources. If both apply to a typed action and one denies while the other asks, the denial wins. A user-scoped exception cannot waive an immutable organization guardrail.

Keep the v0.4 exception contract for eligible rules. Each waiver identifies one rule and an exact host, can name a thread, and requires both an expiry and a use limit. A valid approval reference supplies local audit evidence. Its format check does not authenticate the approver.

Reuse existing configuration ownership and review. For a managed organization, an operator can bind approved pack sources and revisions through existing install or launch configuration. A selector or an approval link in a repository file grants no new trust. Local permissions, guarded tool paths, native sandboxing, and protected CI can each cover a different boundary. A local file or hook running as the agent's own user gives no tamper-resistance guarantee against that agent. An organization that needs that guarantee must keep the relevant configuration and enforcement outside the agent's write access using its existing controls.

Extend the CLI's winning and shadowed origins to report the effective ID, matched selectors, source revision and file location, accepted or rejected override and reason, and snapshot hash. Show the rule's decision and the adapter's actual effect separately. Locally, show both locations for an invalid overlap and give a reason such as changed match, weaker decision, or missing authority. Keep shared observation records categorical and free of paths, approval links, and tool inputs. A rejected candidate leaves the active snapshot and guards in place.

## 3. Instructions, hooks, and checks from one source

Validate the declarations, resolve their scopes, then compile the effective policy once per target context. Render the managed instruction block and derive applicable hook rules and check definitions from that result. Keep the rule IDs and source revision in the outputs so a reviewer can connect a check to the instruction it implements. Preserve text and settings outside AWB's managed blocks. Supply repository projections to the repository's existing tooling for review and application.

| Target | Release status and proposed projection |
| --- | --- |
| Codex | **Released in v0.3.** AWB links `~/.codex/AGENTS.md` to the shared instructions on POSIX and writes a managed copy on Windows. It registers managed entries in `~/.codex/hooks.json`. Hook enforcement requires native trust. The installed hook cannot present an interactive approval prompt. **Proposed.** Render pack policy through the existing instruction entry point. |
| Claude Code | **Released in v0.3.** AWB includes the shared text from `~/.claude/CLAUDE.md` and registers hooks in `~/.claude/settings.json`. **Proposed.** Render pack policy through this include. Prove human prompt delivery on the specific permission path before relying on an `ask`. |
| Antigravity | **Released in v0.3.** AWB's opt-in `~/.gemini/AGENTS.md` include supplies shared instructions. The workspace adapter uses `.agents/hooks.json` for `PreToolUse`. The adapter can deny covered actions and cannot present an interactive approval prompt. **Proposed.** Render pack instructions through the opt-in include and project applicable checks through the workspace adapter. |
| Pluggable agent systems | **Merged for v0.4.** The Copilot CLI preview projects a narrow shell check. **Proposed.** An adapter declares its instruction files, action mappings, fact sources, effect support, and installation or trust requirements. A provider route or skill discovery establishes only that capability. Other paths need their own evidence. |

Instructions guide behavior. A pre-tool hook can enforce only where the harness runs it before the action and honors the returned effect. A generated check definition becomes an enforceable boundary once a trusted runner executes it and the product's CI, release process, or permission system requires its result. A dry run, an advisory observation, or an instruction file alone grants no authority. For example, a CI check can block a merge on an invalid change. To cover a schedule write, the control must run at the write path.

The released v0.3 inbox hook evaluates its distributed rule with the existing fallback. The v0.3 `worker.dispatch` demo observer covers the T3 delegation mapping. Claude's native `Agent` and Codex's `spawn_agent` remain outside that observation path.

The proposed key `routing.inbox.manager_checkpoint_kinds.result` selects a checkpoint route for enrolled Manager results addressed to a configured inbox. It is configurable and defaults to off. A selected Ostrom route redirects a result only when the native hook can resolve `ostrom` on `PATH`. The hook derives availability at send time. When the route is off or the executable is unavailable, an admitted result is stamped for inbox delivery and the hook returns a routing hint. See the [current Worker policy setting](reference.md#chief-pm-inbox) for the existing configuration layer. Decision 3725.

The code merged for v0.4 adds a typed CLI dry run alongside the existing live guards. The CLI uses the shared typed validator and evaluator, reports source locations, and loads the bounded repository file. Setup and status validate the local rule layer, while installation keeps local typed declarations out of compiled `workers.json`. These boundaries determine which paths can count as verified coverage.

For a new projection, compare rendered text with the typed match and effect, and compare the proposed hook or check with the existing guard on supported paths. Use the CLI dry run and categorical `would-deny` events as evidence. Include supported direct and deferred calls, missing facts, and unavailable native trust or prompt delivery where relevant. Promote only the exact reviewed snapshot after parity is established, keeping the previous guard on unsupported paths. This follows the v0.4 progression from validation and dry run to advisory observation and reviewed promotion.

## 4. Public defaults and separately owned organization packs

Ship portable defaults and the shared rule vocabulary with AWB. Let organizations own, version, and install separate packs with their principles, authority assignments, selectors, and controls. An individual can use the public pack without an organization. Keep private packs and their generated artifacts in the operator's existing private source and local setup.

A migration inventory might find compaction thresholds in three places, local-checks text repeated in three files, or drift between an installed policy and its source. Measure each installation against its pinned source. First compare the deployed and reviewed revisions and reconcile intentional local differences, stale generated content, and rules whose scope differs. Map each occurrence to its authoritative declaration or document why it remains manual. Consolidate compaction values that refer to the same trigger and scope. Generate native settings where supported and instructions for steps operators still perform. Project local-checks text into the applicable instruction blocks and compare installed managed output against the selected source and revision. Preserve original private source and local text while reviewing the candidate output. Keep the detailed coverage inventory in the operator's private repository.

A private inventory can use a mapping like this synthetic example:

| Product and applicable scope | Control and intended surface | Evidence to accept coverage |
| --- | --- | --- |
| Atlas, scheduled operations | Operator-only schedule changes for Workers. Instructions and eligible write path. | Stable ID resolves to the approved source. Dry run matches the scope. Observation compares with the legacy guard. Write enforcement is recorded only for a verified adapter path. |
| Cedar, all repository contributors | Required review before merge. Instructions and repository check. | Projected check is required by the repository. A test change without review is blocked at merge. |
| Quarry, interactive sessions | A local maintenance decision requiring human judgment. Instructions and manual review. | The inventory identifies the reviewer and decision evidence. It reports manual coverage. |

For each maintained product, cover every applicable declaration with its scope, owner, output surface, and verification evidence, or record a concrete manual, unsupported, or inapplicable disposition. Verify effective values and rule IDs across generated outputs, account for every intentional difference from the installed state, and check that local text survives generation and rollback. Coverage follows the action path and effect that were verified.

## 5. Owner decisions on format, versioning, and migration

The owner approved strict versioned YAML, schema versioning independent of AWB releases, normalized snapshot hashing, and staged migration with rollback. [Owner approval](https://github.com/onsager-ai/agent-workbench/pull/390#pullrequestreview-6272327996)

### Format requirements

The future organization-pack format is versioned declarative YAML. Its schema must reject duplicate keys, unknown fields, and ambiguous YAML constructs. Keep the existing `workers.yml`, `.awb.yml`, and `exceptions.yml` readers compatible. These are requirements for the future pack format; the current AWB parser's behavior for existing files does not establish that it already guarantees every requirement. The pack model, parser support, and projections remain proposed future work.

### Schema versioning and reproducible snapshots

Version the authored pack schema independently of AWB releases. Validate input under its declared schema, then convert it to a canonical typed representation. Sort IDs and mapping keys and normalize set-valued selectors and conditions. Preserve content and order wherever rendering or evaluation depends on it. Hash the normalized effective policy and target context being reviewed for promotion, including pinned input revisions and relevant adapter capability versions. Track file locations and shadow chains alongside the hash. Formatting alone should preserve the normalized policy. Changing matching, authority, or decision semantics requires an explicit schema version change. Reject unsupported versions and retain the last valid installed policy.

### Staged migration

Run the new reader alongside the existing one. First compare dry-run effective values and installed projections, and report matches, drift, and unknowns. Resolve unknown or unintended differences before switching an affected scope. Then observe candidate decisions while current guards remain active, review the differences, and promote verified scopes one at a time using the exact reviewed snapshot. Preserve legacy inputs, private sources, and unmanaged text during rollout. Older installs continue using their existing formats and retain their existing drift status, including unknown when there is no verified reference. Roll back by reinstalling the prior reviewed revision or selecting the prior snapshots and guards through the existing setup path.

The rule for resuming sessions from launch-bound policy snapshots remains open for a later owner decision.

### Carrying forward policy review receipts

An exact-head receipt records policy review for one pull request at its full head commit SHA, with references to the canonical decisions cited for that review. Until carry-forward enforcement is available, record these receipts by hand and obtain a fresh receipt whenever the head changes.

The approved `policy.receipt.carry_forward` rule will be enforced in the existing **Policy decision record** workflow. That workflow may accept an earlier receipt for the current head only when all of these conditions hold:

- The canonical cited decisions are unchanged from the original receipt.
- An independent reviewer attests `No policy change` for the exact delta from the previously covered head SHA to the current head SHA. Verify the reviewer through the authenticated identity attached to the review and establish that it is distinct from the identity responsible for the change. A name in review text or separate sessions using the same shared identity cannot establish independence.
- Every step links its prior covered SHA to its reviewed SHA, forming an unbroken chain within the pull request from the original exact-head receipt to the current head. Retain the original receipt and the authenticated review reference for each step.

Require a new exact-head receipt if the policy rules or cited decisions change, or if any required evidence is missing or unverifiable. The new receipt starts a new chain.
