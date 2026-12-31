# Agent Workbench Policy Migration Inventory

This inventory distinguishes the published v0.6.0 package (`306b8312`),
the shared Rust resolver merged in #463 (`c525b64b`), and the enforcement
changes in this source tree. Named tests describe assertions. A passing build
or a catalog listing alone cannot establish that a particular host enforces a
rule. See [configuration and compatibility](#4-configuration-and-compatibility)
for migration details.

## Authority and composition

**Start with the operation.** The caller needs every applicable permission.
A configured restriction can stop a request. Only the system that controls
the effect can establish that the operation ran.

1. **Product.** The Rust catalog defines known resource/action pairs, evidence
   requirements and limits. Built-in checks protect configuration, secrets,
   branches, runtime state and operator commands regardless of user rules.
   The bundled Worker configuration supplies defaults. Its routine intake
   rule has a historical advisory contract.
2. **Installation.** The operator selects the optional team skill and local
   settings. The compiler resolves defaults, team settings, local overrides
   and selected Worker profiles into `workers.json`. This file is generated.
   Editing it is outside the supported configuration path. A team preference
   that the same operator can replace is unsuitable as an organization-wide
   security guarantee. Mandatory organization restrictions need a separately
   controlled policy layer or native service.
3. **Rules.** A local rule can add a predicate or tighten a distributed rule
   with the same ID, action and conditions. Ordered effects are `allow`,
   `ask`, `deny` from least to most restrictive. Equal decisions retain the
   original source. An operator opts into live checks with
   `policy.rule_mode: enforce`. Absent or `preview` leaves typed rules inactive.
   A repository may tighten an existing decision or add a denial in the
   modern format. It cannot enable enforcement, add grants, select the
   caller's role or replace an existing predicate. The harness checkout
   selects the caller policy, including identity and observation limits.
   A supported tool working directory can add a second set of restrictions.
   For a directory the tool may create, the nearest existing parent supplies
   the worktree boundary. An unresolved parent traversal or dangling link
   blocks the call when the loader cannot establish the boundary.
   Each repository tightens its own profile. Both sets of findings enter
   the same resolver, even when local rule IDs coincide. Read-only status
   from either profile still applies. This cannot identify arbitrary targets
   inside a script or follow a shell's later directory changes. A writable checkout is
   suitable for local conventions. Keep mandatory protections upstream.
4. **Agents and assignments.** A pinned agent policy describes resources,
   role grants, defaults, denials and evidence. A category default applies
   to a resource type and action within a role. A matching category with
   explicit `can` entries requires a matching selector. A deny default permits
   explicit grants and an allow default remains bounded by the authenticated
   assignment and every denial. Additional layers can only restrict.
   A Manager may delegate to an independently authorized writer without
   holding write access. Later delegation cannot widen the child's ceiling.
   Explicit denials, read-only constraints and applicable limits follow it.
5. **Time and execution.** Evidence of approval must cover the relevant
   operation and still be valid at use. A missing or stale mandatory fact
   cannot produce a permit. The exception inventory alone grants nothing.
   Native permissions, descriptor checks and destination checks can still
   refuse. When a response is lost, reconcile with the destination before
   repeating an effect.

The [resolver](../crates/policy/src/engine.rs) orders denial, approval,
rewrite and allow. Warnings carry information only. Equal priorities use
the first finding. Conflicting rewrites refuse, and a denied batch yields no
replacement. When a live typed rule needs approval and the adapter cannot
deliver it, AWB withholds the call. An incomplete potentially stronger
restriction cannot be silently skipped. An allow only clears that layer.

## Capability matrix

The first two columns after the family describe inputs and decision logic.
The third identifies the component that can stop an operation. **Preflight**
means the hook can withhold a request it receives. The last column distinguishes
that decision from evidence of execution. A local audit entry is best effort
except where the operation explicitly requires a receipt. §§3–5 give source
and test references, including platform exclusions.

| Family | Configurable by | Evaluable from | Enforced at | Auditable evidence |
| --- | --- | --- | --- | --- |
| File reads, writes, patches and protected state | Pinned role and workspace, fixed exclusions | Structured paths, action, parent creation, policy digest | Guard preflight on supported requests, hard protection on recognized writes | Hook block and revision, no file receipt |
| Contained writes | Host assignment and role | Verified checkout, bound targets and fresh evidence | Linux embedded writer only | Host callbacks and completed count, partial write possible |
| Shell, Git and GitHub | Fixed safety rules, observed tool restrictions, GitHub advice setting | Parsed commands, local repository, refs and recognized filters | Hook preflight on classified forms, branch and credential rules can block | Block or advice, no proof of process or remote outcome |
| Native tool and MCP calls | Trusted typed rules and restrictive repository rules | Observed tool and available caller facts | Covered hook requests and decoded batch members | Hook finding, no downstream server receipt |
| Browser | Profile URLs, grants and tool restrictions | Profile, URL, tab and turn evidence | Supported preview tools before use | Refusal or approval use, no page outcome |
| Worker launch, model and provider | Operator tiers and profiles, pinned Worker run, role and assignment | Identity projection, model, provider, effort, isolation, run facts | Registered dispatch checks, native sandbox or embedding host for isolation | Denials, input changes and approval use, no proof of runtime identity from a prompt |
| Messages and routing | Trusted addresses, sender rules, modes and typed restrictions | Sender evidence, target, class, footer and mode | Send preflight, required queue or rewrite, failover receipt | Local refusal, rewrite or required failover record, T3 owns delivery |
| Routine intake, Manager limits and thread reads | Intake options, configured limits and tighter repository caps | Routine classification, requested limits and turn state | Advice only, separate hard queue and Worker checks still apply | Advisory event only |
| Schedule creation and changes | Registered preferences, typed restrictions, fixed ownership checks | Operation, caller, existing state, cadence and overlap | Observed schedule calls and recognized automation, scheduler owns firing | Refusal or supplied request ID, no proof of firing |
| One-shot jobs and thermal limits | Registered jobs, profiles, host and resource settings | Local lineage, expiry, claims and sensors | Hook admission and direct Linux runner | Claims, process outcome and operational records |
| Planned retry, timeout and spend | Worker settings | Configured budget and caps | Guidance unless a harness actually owns the limit | Configuration and diagnostics only |
| Service calls and shared retry counters | Role and assignment, target, evidence, usage limits | Fresh host facts and catalog bindings | Embedded authorization and transaction recheck at destination | Decision callback, destination receipt or unknown outcome |
| Installer, trust, transfer and operator mutations | Fixed ownership and safety policy, selected home and transfer roots | Command, file identity, journal, digest, private configuration | Recognized agent calls plus direct checks at the owning CLI | CLI results, journals or verified artifact, no automatic fleet adoption |
| Advisory journal, responsibilities and triage | Advisory revision, visibility rules and opt-in settings | Scoped facts and authorized observations | Visibility and publication checks, recommendations confer no authority | Advisory output or journal revision |
| Exception inventory and roster | Operator files and selected supported mode | Definitions, claim metadata and local projection | File integrity checks only, no live exception grant or roster authority | Status and comparison records |
| CI policy decision record | PR description and changed paths | Trusted base workflow and PR metadata | Repository check only | Check conclusion, no tool or deployment authority |

## 1. Source Tree vs. Shipped Package Verification

Inspection of `package.json`, `.github/native-package.mjs`,
`crates/install/build.rs`, `crates/install/public-skills.txt`, and
`crates/cli/build.rs` at `306b831271d765d46ca8d5af8a915c8196c63ef3` establishes
the exact boundary between shipped runtime code and unshipped repository
sources:

| Artifact | Location at `306b8312` | Shipped in `@onsager/awb` v0.6.0? | Notes |
| --- | --- | --- | --- |
| npm launcher | `bin/native.mjs` (`package.json` `bin.awb`, `bin.agent-workbench`) | Yes (`files: ["bin/native.mjs", "bin/native/"]`) | Spawns platform Rust binary `bin/native/awb-<platform>-<arch>`. |
| Rust workspace binary | `crates/{cli,hooks,install,policy,resources,schema}` | Yes (compiled into `awb` binary) | Sole active CLI, installer, and hook runtime. |
| Bundled public skills | 20 non-executable files listed in `crates/install/public-skills.txt` | Yes (embedded via `crates/install/build.rs` `include_bytes!`) | Markdown, `workers.yml`, and `automations.schema.json` only. |
| Bundled JSON/YAML metadata | `crates/resources/catalog.json`, `crates/schema/awb.schema.json`, `crates/install/src/settings/inventory.json`, `skills/orchestrate-harnesses/workers.yml` | Yes (`include_str!`) | Compiled into the binary. |
| Historical JS CLI & scripts | `bin/awb.mjs`, `bin/prune.mjs`, `skills/orchestrate-harnesses/scripts/*`, `skills/workbench-setup/scripts/*`, `skills/workbench-setup/vendor/yaml/*` | **No** (excluded by `package.json` `files` and `public-skills.txt`) | Present in Git and exercised by `tests/*.test.mjs`, but never packaged or installed by v0.6.0. |
| Legacy Python script | `skills/workbench-setup/scripts/workbench.py` | **No** | Recognized by `crates/hooks/src/shell/operator.rs` only to block agent invocations of older installs. |

## 2. Policy entry points

- Registered harness hooks still read the installer's compiled `workers.json`
  for Worker settings and local authority. [Hook code](../crates/hooks/src/lib.rs) collects
  observations, and [the engine](../crates/policy/src/engine.rs) resolves typed
  findings. Platform parsing, state reads, persistence, and hook replies stay
  with the adapters. [Built-ins](../crates/policy/src/builtins.rs) supply rule
  metadata and some decisions. A catalog entry alone shows no call coverage.
- `awb rules test` reads the existing config layers and evaluates
  `inbox.send`, `schedule.write` and `agent.tool.invoke` through the
  [same typed evaluator](../crates/policy/src/compat/configured.rs) used by
  [live rules](../crates/policy/src/builtins.rs). Hook coverage depends on
  registration, the compiled mode and the facts exposed by the harness.
- `awb policy check` and opt-in `awb policy guard` load `agents.yml` and
  explicit restrictive overlays. Guard registration invokes structured
  workspace preflight with a policy digest and optional T3 run pin. The
  library entry points for full authorization, service dispatch, contained
  writes, and held children still require an embedding host.
- `awb policy preview|approve|apply|inspect|history|rollback|evaluate|managed`
  is the separate advisory CLI. Its journal can change the advisory revision.
  Its results grant no tool authority.

## 3. Rules and enforcement paths

Test names below refer to the linked source file. A family test documents the
cases it exercises. It does not establish parity for every matcher or command.

### 3.1 Workspace and shell

| Baseline item | Current path and scope | Verification |
| --- | --- | --- |
| `protected-config-write`, `exception-state`, `one-shot-state` | Structured edits and patch paths use `ProtectedPaths` in [hook lib](../crates/hooks/src/lib.rs). Shell operands and redirects use [shell paths](../crates/hooks/src/shell/paths.rs). Transfers use [admission](../crates/hooks/src/shell/admission.rs) and CLI share checks. These hard checks cover trusted settings, runtime and credential paths, exception files and claims, Worker policy and one-shot state. The [shared inventory](../crates/resources/src/protected.rs) supplies protected roots. Operand decoding, alias checks and descriptor checks depend on the caller. | [Shell tests](../crates/hooks/src/shell/tests.rs), `protects_write_operands_redirects_and_selected_home`, `protects_native_state_with_selected_workers`, and `protects_destinations_through_dangling_symlinks`. [runtime path tests](../crates/hooks/src/runtime_paths/tests.rs), `both_routes_resolve_target_aliases_but_reject_untrusted_state`. No cross-adapter path-list parity test is cited here. |
| `declarative-guard`, `WORKSPACE_CONFIG` | [Guard](../crates/hooks/src/guard.rs) pins digest, role and checkout. [workspace preflight](../crates/hooks/src/workspace.rs) checks supported structured targets and independent permission for missing parents. Shell, wrapped or unsupported requests do not enter this path as workspace operations. [Workspace resources](../crates/resources/src/workspace.rs) retain hard exclusions for trusted harness metadata, Git and AWB config, links and unsafe paths. Preflight does not contain the harness's later file operation. | [CLI guard tests](../crates/cli/tests/guard.rs), `generated_registration_pins_real_hook_scope_role_and_layers`. [workspace tests](../crates/hooks/tests/workspace.rs), `rejects_links_path_aliases_protected_metadata_and_wrong_checkout`, `parent_creation_needs_its_own_permission`, and `malformed_and_unsupported_requests_never_reach_the_host_check`. |
| Contained workspace execution | [Contained writer](../crates/hooks/src/contained.rs) uses Linux descriptor-relative checks and revalidation. It handles Claude `Write`/`Edit`, a subset of Codex patches and Antigravity `write_to_file`. Move, delete and directory creation are outside this executor, as are `MultiEdit` and `NotebookEdit`. This remains a library API. | [Contained tests](../crates/hooks/tests/contained.rs), `codex_rejects_unsupported_effects_and_duplicate_bindings_before_any_write`, `wrong_checkout_descriptor_and_unimplemented_directory_creation_refuse_effects`, and `links_never_receive_file_effects`. |
| `read-only-worker` for edits, state and shell | [Identity](../crates/hooks/src/identity.rs) and [hook lib](../crates/hooks/src/lib.rs) deny matching edits, patch and state mutations. [Shell mutation](../crates/hooks/src/shell/mutation.rs) classifies writes and multi-command calls, with a narrow Windows read allowlist. This static shell check does not confer native sandbox protection or classify arbitrary interpreter and network effects. | [Protocol](../crates/hooks/tests/protocol.rs), `edit_and_patch`. [shell tests](../crates/hooks/src/shell/tests.rs), `read_only_posix_shell_classifies_writes_and_reads` and `read_only_windows_shell_accepts_standalone_literal_reads`. |
| `manager-edit`, `manager-shell-write` | [Turn state](../crates/hooks/src/identity/turn.rs) and [hook lib](../crates/hooks/src/lib.rs) record advice or approval use. Memory edit and shell redirect exemptions are still separate, with different tool and field coverage. The single-command `ostrom-goal` and share handling remain in the hook. | [Shell tests](../crates/hooks/src/shell/tests.rs), `memory_redirect_exception_requires_a_literal_memory_destination`. No common edit/patch/redirect exemption test is cited here. |
| `operator-command`, `operator-command-error`, `ostrom-connect` | [Operator parser](../crates/hooks/src/shell/operator.rs) retains protected launcher and package grammar, including refusals on unverifiable protected commands. The protected set includes `sync` and policy journal mutations (`preview`, `approve`, `apply`, `rollback`, `managed`). `history` and `inspect` are read operations. [Shell scan](../crates/hooks/src/shell.rs) retains the Ostrom connect block outside Copilot. | [Shell tests](../crates/hooks/src/shell/tests.rs), `operator_aliases_wrappers_and_packages`, `protected_parse_errors_accompany_block_and_keep_independent_advice`, and `inventory_help_and_shell_data_are_safe`. See the same suite for journal and sync aliases. |
| `one-shot-job`, `host-job-admission`, interrupted-install `worker-config` | [Shell admission](../crates/hooks/src/shell/admission.rs) identifies standalone foreground invocations and matching host jobs. [compatibility](../crates/policy/src/compat/worker.rs) checks registry and Worker facts. Linux CLI admission checks the job and caller, and matching registered hosts deny bare `systemd-run` through the hook. [Hook lib](../crates/hooks/src/lib.rs) retains the hard interrupted-install check before protected requests. | [Protocol](../crates/hooks/tests/protocol.rs), `registered_job_admission`. [CLI dispatch](../crates/cli/tests/dispatch.rs), `global_home_applies_to_hook_recovery_checks`. Direct job execution is tracked below. |
| `share-safety`, `manager-share-path` | [Shell admission](../crates/hooks/src/shell/admission.rs) and [hook lib](../crates/hooks/src/lib.rs) retain the Unix transfer checks, including credential aliases, protected downloads and existing paths. Path and staging advice has no authorizing effect. The hook skips these transfer path checks on Windows. Native transfer itself requires Unix. | [Protocol](../crates/hooks/tests/protocol.rs), `share_and_automation_admission`. Direct transfer checks are tracked below. |
| `ostrom-checkpoint` | Removed with the historical JS runtime and the stale inventory row. It had no shipped Rust check at baseline. | The [built-in catalog](../crates/policy/src/builtins.rs) omits the rule. The [layout test](../tests/layout.test.mjs) “source tree has no legacy runtime entry points” covers removal of the source entry point. |

### 3.2 Git, GitHub, MCP and browser

| Baseline item | Current path and scope | Verification |
| --- | --- | --- |
| `protected-branch`, `protected-branch-push`, `protected-branch-reset`, `force-push` | [Git adapter](../crates/hooks/src/shell/git.rs) still parses local context, aliases and refspecs. [Built-ins](../crates/policy/src/builtins.rs) own the fixed branch predicate and metadata. Local branch advice is distinct from push, reset and force-push refusals. | [Shell tests](../crates/hooks/src/shell/tests.rs), `git_uses_local_branch_and_effective_directory`, `git_push_uses_refspecs_remote_config_and_aliases`, and `git_push_resolves_tracking_and_per_invocation_config`. |
| `github-polling`, `github-jq-secret`, `github-api-shape` | [Shell scan](../crates/hooks/src/shell.rs) still advises on polling and unsafe API read shapes, and denies recognized credential-reading jq forms using the [built-in predicate](../crates/policy/src/builtins.rs). The operator can explicitly import the agent document's `warn` or `off` preference during setup. Only the polling advisory can be disabled. | [Shell tests](../crates/hooks/src/shell/tests.rs), `github_polling_is_advisory_and_only_tracks_commands` and `native_windows_syntax_and_github_api`. [Shell integration](../crates/cli/tests/shell_policy.rs) covers both modes and exclusion of grants. |
| `pr-watch-target`, PR-watch `worker-automation`, `pr-watch-status` | [Identity watch handler](../crates/hooks/src/identity.rs) retains target and Worker advice. The watch advisory still shares an ID with the persistent-automation denial, but [built-ins](../crates/policy/src/builtins.rs) list the checks separately. Historical JS-only `pr-watch-status` is removed, including its catalog entry. | [CLI inventory test](../crates/cli/tests/settings.rs), `inventory_reads_selected_compiled_policy_and_returns_real_metadata`, covers the metadata. No separate PR-watch protocol test is cited here. |
| Declarative Git, repository and service actions | [Catalog](../crates/resources/catalog.json), [authorization](../crates/policy/src/enforcement.rs) and [service dispatch](../crates/policy/src/dispatch.rs) require operation and assignment evidence, including applicable review and CI facts. The dispatcher denies unsupported or unaccounted-for effects before executing a batch. No native Git or GitHub hook invokes this service dispatcher. | [Authorization tests](../crates/policy/tests/enforcement.rs), `proposal_uses_the_observed_base_and_assigned_source_branch` and `release_publishes_only_the_reviewed_and_tested_bytes_to_the_pinned_target`. [dispatch tests](../crates/policy/tests/dispatch.rs), `dispatch_rechecks_release_evidence_and_current_policy_at_commit` and `dispatch_withholds_unsupported_and_missing_members_before_any_effect`. |
| Wrapper and batch handling | [Protocol](../crates/hooks/src/protocol.rs) normalizes registered tool names and extracts child calls. [Hook lib](../crates/hooks/src/lib.rs) evaluates the children and combines compatible rewrites subject to denial precedence. A harness that cannot apply a required rewrite receives a denial. | [Protocol tests](../crates/hooks/tests/protocol.rs), `nested_calls` and `selected_home_and_rewrite`. [engine tests](../crates/policy/src/engine.rs), `rewrites_coalesce_by_replacement_and_conflicts_fail_closed`. |
| `worker-secret`, `worker-environment-link`, `antigravity-ask-question`, `thread-observation` | [Identity](../crates/hooks/src/identity.rs) supplies verified context to [built-in checks](../crates/policy/src/builtins.rs). Secret requests and environment changes require native Manager authority. Antigravity's background check blocks on active work or unreadable evidence. Thread list and read guidance is advisory. In enforce mode the session checkout can lower the installed observation thresholds in memory. In preview mode the hook uses the installed thresholds. | [Identity tests](../crates/hooks/src/identity/tests.rs), `antigravity_question_checks_native_background_state` and `inbox_and_thread_observation_advice_does_not_log_payload`. [Installed hook test](../crates/cli/tests/live_policy.rs), `installed_policy_composes_user_rules_and_checkout_restrictions_in_memory`, verifies guidance above the local read limit and an unchanged Worker bundle. |
| Generated Claude read-only tool allowlist | [Profiles installer](../crates/install/src/profiles.rs) still projects configured tier access into native agent frontmatter and uses a fixed read-only tool list. `agents.yml` grants do not drive that list. | Installer regression coverage is listed under CLI effects. No declarative grant-to-profile projection exists. |
| `manager-turn-grant`, `browser-profile`, `browser-grant`, `browser-evaluate`, `browser-tab`, `browser-url`, `browser-profile-switch`, `browser-state`, `browser-manager` | [Turn adapter](../crates/hooks/src/identity/turn.rs) supplies current approval, transcript, caller and saved profile state. [Built-in browser rules](../crates/policy/src/builtins/browser.rs) check configured profiles, current grants, fresh tabs, allowed HTTPS paths, script evaluation, and profile switches. The adapter retains turn-state integrity, persistence and Worker checks. Ordinary browser calls outside an eligible Manager turn are advisory where the adapter allows the request. | [Identity tests](../crates/hooks/src/identity/tests.rs), `native_browser_grant_is_private_current_and_bound_to_one_harness`. Coverage of every browser rule and harness is unverified here. |

### 3.3 Worker delegation and local identity

| Baseline item | Current path and scope | Verification |
| --- | --- | --- |
| `read-only-worker`, `worker-config`, `worker-config-unavailable`, `l3-approval`, `reviewer-isolation`, `worker-sandbox` | [Dispatch adapter](../crates/hooks/src/identity/dispatch.rs) and [Codex parser](../crates/hooks/src/identity/codex.rs) retain native tool and CLI gates. [Built-in dispatch](../crates/policy/src/builtins/dispatch.rs) and [Worker compatibility](../crates/policy/src/compat/worker.rs) share tier matching, model and approval predicates. Native CLI sandbox restrictions, missing-policy decisions and the existing route-specific approval parsing still apply. | [Identity tests](../crates/hooks/src/identity/tests.rs), `delegation_enforces_opt_in_approval_read_only_isolation_and_model_tier`, `codex_shell_checks_flag_precedence_and_nested_invocations`, and `only_a_standalone_literal_codex_review_can_use_the_read_exception`. |
| `delegation-model`, `delegation-tier`, `delegation-isolation`, `model-override`, `inherited-model`, `worker-effort`, `native-subagent`, `thread-launch`, `thread-launch-authority` | [Identity](../crates/hooks/src/identity.rs) and its [dispatch adapter](../crates/hooks/src/identity/dispatch.rs) retain route, preferred tier/isolation, model and effort advice. Antigravity native subagent calls also meet the hard Worker/config check. The Claude post-tool response and transcript paths still supplement dispatch checks. The ladder now describes differing effort as advisory. | [Identity tests](../crates/hooks/src/identity/tests.rs), `batch_launch_checks_each_model_and_configure_uses_exact_local_pair`. [protocol tests](../crates/hooks/tests/protocol.rs), `selected_home_and_rewrite`. No unified post-tool model verification test is cited here. |
| Dispatch input defaults and stamps | [Built-in dispatch](../crates/policy/src/builtins/dispatch.rs) prepares eligible model and effort defaults and Worker prompt stamps. The hook retains harness-specific rewriting. Model checks see the prepared input when the hook can rewrite, so an injected default can satisfy the missing-model check. A prompt stamp supplies no authenticated assignment. | [Protocol tests](../crates/hooks/tests/protocol.rs), `selected_home_and_rewrite`. [Worker compatibility test](../crates/policy/src/compat/worker.rs), `exact_provider_route_and_legacy_fallback_remain_distinct`. |
| Held-child delegation and `--t3-run` | [Delegation library](../crates/policy/src/delegation.rs) and [native session adapter](../crates/hooks/src/delegated.rs) require an exact run, separate approval, inherited denials, read-only state and a non-widening descendant ceiling. Only the [guard run pin](../crates/hooks/src/guard.rs) has live hook registration. It matches local run evidence without starting or containing the child. | [Delegation tests](../crates/policy/tests/delegation.rs), `binds_a_separately_authorized_writer_to_the_exact_run` and `preserves_scoped_denials_and_limits_scope_across_a_second_handoff`. [native session tests](../crates/hooks/tests/delegated.rs), `native_session_rejects_changed_state_and_read_only_edits`. [CLI guard tests](../crates/cli/tests/guard.rs), `run_pin_survives_registration_and_is_rechecked_by_the_hook`. |

[Local T3 access](../crates/hooks/src/identity/state.rs) uses a bounded,
read-only snapshot. Missing, malformed and ambiguous rows have distinct
outcomes. Claude can treat an unmapped native session as a Manager subject to
Worker markers, while scheduling requires enrollment. Codex needs valid
explicit enrollment when the native mapping is absent, and a missing database
with a supplied T3 thread ID is invalid. Antigravity needs a listed top-level
thread for Manager authority and treats an unresolved caller as a read-only
Worker. Schedule state, active background work and run pins require their own
evidence. A local record supplies neither freshness nor proof of control of the
caller. The direct job runner now shares the guarded database reader, with its
own job, lineage and executor checks. See
[local T3 records](reference.md#how-the-hook-checks-local-t3-records) and the
[identity fixtures](../crates/hooks/src/identity/tests.rs)
`native_t3_mapping_rejects_children_ambiguity_and_missing_projection` and
`run_pin_rejects_incomplete_or_ambiguous_projection`.

### 3.4 Messaging and automation

The hook treats T3 requests as proposals. A sender's claimed footer cannot
select the caller or its role. Local harness and T3 evidence supplies those
facts, with the limits in §3.3. A matching Chief, Coordinator, parent or
configured Manager address describes a route. It cannot authenticate the
recipient's process. A queue rewrite must be supported by the adapter, and
typed checks cover both the requested and rewritten delivery. Built-in
sender routing and queue requirements also apply to attachments, queue edits
and promotions in preview mode. This closes an alternate path around the
same inbox restrictions. Only text sends support stamping and queue rewrites.
An attachment
send has automatic delivery. Editing a queued message supplies new text,
while promotion to steer supplies no message text. Rules that require missing
facts can therefore block a promotion. Read, reorder and cancel are outside
`inbox.send`. An interrupted install blocks queue mutations while leaving
list and read available. T3 owns queue state, final delivery and downstream effects.

Use [typed conditions](../website/docs/repository-config.md#rule-contract)
for additional restrictions on the sender, recipient, message kind, footer
and mode. Built-ins implement required rewrites, escalation destinations and
the failover receipt. Rules cannot invent an authenticated sender, rewrite
arbitrary content or add a new destination. An Ostrom lookup can inform
advice. It does not authorize delivery. See [message facts](../crates/hooks/src/identity/message.rs)
and [batch regressions](../crates/hooks/tests/live_rules.rs).

| Baseline item | Current path and scope | Verification |
| --- | --- | --- |
| `inbox-delivery` | The public [built-in rule](../crates/policy/src/builtins.rs) blocks covered inbox sends and queue delivery changes when the [message adapter](../crates/hooks/src/identity/message.rs) cannot verify the destination address or delivery mode. It applies in preview. Typed `inbox.send` restrictions use `configured-rule` in enforce mode. Both are preflight checks. T3 owns delivery. | [Identity tests](../crates/hooks/src/identity/tests.rs), `inbox_defaults_distinguish_null_from_malformed_or_ambiguous_routing` and `live_inbox_uses_exact_identity_and_evaluates_both_delivery_modes`. |
| `wb-msg-footer`, queue rewrite, stamping, shadow signing, `worker-send-mode` | [Built-ins](../crates/policy/src/builtins.rs) choose queue handling. [Message adapter](../crates/hooks/src/identity/message.rs) still verifies sender and footer, allocates the sequence, applies the rewrite and calls [shadow signing](../crates/hooks/src/identity/signing.rs). Worker sends to recognized Managers must already queue. Stop warns about a misplaced footer. Claude PostToolUse can return the stamped ID. The optional shadow signature supplies no authority. | [Identity tests](../crates/hooks/src/identity/tests.rs), `pretool_rewrites_manager_inbox_and_preserves_worker_queue_denial` and `shadow_signing_uses_the_existing_verified_binding_and_v1_envelope`. |
| `chief-inbox`, `chief-routing`, `chief-routing-failover` | [Messaging built-ins](../crates/policy/src/builtins/messaging.rs) evaluate admission, sender routing and failover facts. [Compatibility](../crates/policy/src/compat/configured.rs) evaluates the installed routine intake rule using `intakeEnabled` and `messageKind` only. The bundled `chief-inbox` decision remains advice. A different ID in enforce mode can block the same send. The separate queue check can deny. Direct Chief admission still omits `handover`. The [audit adapter](../crates/hooks/src/audit.rs) must record a verified failover receipt before allowing that send. | [Messaging tests](../crates/policy/src/builtins/messaging.rs), `chief_checks_reply_scope_and_status_intake` and `routine_inbox_advice_precedes_the_legacy_admission_warning`. [protocol tests](../crates/hooks/tests/protocol.rs), `worker_inbox_intake` and `required_failover_receipt`. [Identity tests](../crates/hooks/src/identity/tests.rs), `chief_failover_receipt_requires_a_verified_stamped_queued_send`. A required failover now blocks on an unsupported send or failed stamp, including a queue-only rewrite. Historical JS handover admission is outside this coverage. |
| `awb escalate` and prompt triage | [Report CLI](../crates/cli/src/report.rs) formats escalation through [inbox compatibility](../crates/policy/src/compat/inbox.rs) and rejects `--send`. Its footer still uses second precision. The send hook stamps minute precision for validators. [Hook lib](../crates/hooks/src/lib.rs) retains opt-in top-level Claude prompt triage and audit. `awb triage report` reads private audit records. | [CLI report tests](../crates/cli/tests/report.rs), `escalation_requires_config_and_never_sends` and `triage_report_reads_only_private_synthetic_audit_files`. [protocol tests](../crates/hooks/tests/protocol.rs), `claude_prompt_triage`. |
| `worker-automation`, `worker-persistent-automation`, `unknown-automation` | [Built-in authority](../crates/policy/src/builtins.rs) decides from verified caller and maintenance facts. [Schedule adapter](../crates/hooks/src/identity/schedule.rs) and [shell admission](../crates/hooks/src/shell/admission.rs) collect them for native and shell persistence. Delete and pause-only forms are outside the persistent-automation gate. Other checks still apply. Typed `schedule.write` applies separately to recognized scheduling tool calls in enforce mode. Shell persistence checks do not imply typed scheduler coverage. | [Protocol tests](../crates/hooks/tests/protocol.rs), `share_and_automation_admission` and `shell_automation_manager_schedule`. |
| `schedule-scope`, `schedule-loop`, `schedule-duplicate`, `schedule-overlap`, `schedule`, `schedule-authority`, deterministic `clientRequestId` | [Scheduling built-ins](../crates/policy/src/builtins/scheduling.rs) apply scope, state and equivalence rules. The [adapter](../crates/hooks/src/identity/schedule.rs) validates input, queries local ownership, active runs and duplicates, normalizes cadence, and provides the create rewrite. Missing required evidence denies remote scheduling. Schedule preference and authority records remain advice. | [Identity tests](../crates/hooks/src/identity/tests.rs), `schedule_requires_current_manager_binding_and_rejects_equivalent_or_running_tasks` and `configured_schedule_creation_uses_stable_idempotency_key`. [scheduling tests](../crates/policy/src/builtins/scheduling.rs), `explicit_scope_requires_matching_evidence` and `scheduled_turn_takes_precedence_over_manual_overlap`. |

### 3.5 Operational checks and direct CLI effects

Direct commands apply their own checks. Running a command outside a registered
hook does not invoke that hook's Worker, shell or identity policy.

| Baseline item | Current path and scope | Verification |
| --- | --- | --- |
| `manager-work-limit`, native compaction | [Turn adapter](../crates/hooks/src/identity/turn.rs) still counts calls and advises after the fixed harness limits, with its existing exemptions. `manager_turn_cap_mode` is accepted but does not harden the advice. [Installer context](../crates/install/src/context.rs) and [profiles](../crates/install/src/profiles.rs) still project legacy context settings into native Claude and Codex config. The engine does not send idle compaction prompts. | [Installer test](../crates/install/src/lib.rs), `codex_context_conflict_aborts_the_shared_registration_transaction`. [Identity test](../crates/hooks/src/identity/tests.rs) `legacy_turn_cap_and_stop_settings_do_not_activate_blocking` checks both inactive settings on Codex. |
| Thermal guard and optional logger | [Thermal CLI](../crates/cli/src/ops/thermal.rs) retains Linux sensor checks, the exclusive gate, process-group stop and elapsed-time limits. The logger remains opt-in. New uninstall recognizes unchanged native or historical units. This does not gate arbitrary user-shell commands or activate a logger. | [Ops tests](../crates/cli/tests/ops.rs), `thermal_gate_uses_the_selected_home_and_argv_separator`. [thermal unit test](../crates/cli/src/ops/thermal.rs), `uninstall_recognizes_only_exact_owned_units`. No live service or sensor verification is claimed. |
| Registered one-shot runner | [CLI executor](../crates/cli/src/ops/one_shot.rs) reads bounded config and now uses the hook's local T3 reader. [compatibility](../crates/policy/src/compat/worker.rs) checks host, job, selected profile and writable Worker tier. The runner retains expiry, lineage, single-use claims, Linux systemd quota, niceness and timeout checks, optional thermal admission, and registration/cgroup rechecks at execution. Its thread ID is ambient local evidence. | [Runner tests](../crates/cli/src/ops/one_shot.rs), `sqlite_lineage_and_selected_worker_tier_control_admission`, `registration_recheck_requires_the_same_job_and_thermal_enrollment`, `thermal_refusal_leaves_the_claim_available_until_admission`, and `unit_requires_v2_matching_name_and_niceness`. |
| Retry and budget targets | [Worker settings](../crates/install/src/settings/workers.rs) retain `max_auto_rework`, `timeout_s`, `budget_usd` and `weekly_brake_percent` as planning inputs. A repository can lower the planning cap. No hook uses it to count retries or enforce spending. [Service dispatch](../crates/policy/src/dispatch.rs) can enforce the separate declarative CI retry limit only with a host that reserves budget and commits the effect. | [CLI settings tests](../crates/cli/tests/settings.rs), `repository_additions_and_caps_enforce_profile_restrictions`. [dispatch tests](../crates/policy/tests/dispatch.rs), `dispatch_hands_retry_budget_to_ci_across_sessions_and_withholds_a_concurrent_loser`. No live CI service uses the library path. |
| Standalone and embedded advisories | [Advisory CLI](../crates/cli/src/advisory.rs) and [managed reader](../crates/cli/src/managed.rs) keep their own publication checks. [Embedded responsibilities](../crates/policy/src/responsibilities.rs) keep source visibility, revision and item-count checks against the assignment. Both use the [fact evaluator](../crates/policy/src/lib.rs), including the shared condition check. Advice does not authorize a retry or another effect. | [Local CLI tests](../crates/cli/tests/local.rs), `rollback_is_a_new_approved_revision` and `managed_and_local_evaluate_the_same_revision`. [responsibility tests](../crates/policy/tests/responsibilities.rs), `build_advice_uses_the_assigned_attempt_and_grants_no_retry` and `checks_source_target_viewer_and_fact_contract`. |
| `awb decide` | [Decide CLI](../crates/cli/src/decide.rs) makes the configured HTTP(S) advisory request directly, retaining private key-file, endpoint, redirect and timeout checks. It keeps its own pre-migration fallback for legacy `decide.json`. | [Decide tests](../crates/cli/tests/decide.rs), `explicit_home_selects_config_even_when_awb_home_is_set` and `endpoint_rejects_credentials_query_and_non_http_schemes`. |
| Exceptions, `policy-error`, audit and lineage | [Exception status](../crates/install/src/status/policy/exceptions.rs) validates definitions and counts claims. The hook protects those files but never claims or applies them. [Hook inspection](../crates/hooks/src/lib.rs) records evaluation errors as observations and retains required refusal paths, including Copilot protocol errors. [Audit](../crates/hooks/src/audit.rs) retains private file handling, redaction, provenance and mandatory failover receipts. | [Status tests](../crates/install/src/status/policy/tests.rs), `exception_status_is_ordered_and_read_only` and `diagnostics_treat_symlinked_exception_files_and_claims_as_invalid`. [protocol tests](../crates/hooks/tests/protocol.rs), `operator_errors_and_redaction` and `audit_file_permissions`. [identity tests](../crates/hooks/src/identity/tests.rs), `audit_exports_only_normalized_approval_and_verified_projection_fields`. |
| Installer, trust and rollback | [Installer](../crates/install/src/lib.rs) and [registration](../crates/install/src/registration.rs) retain lock and rollback journal, ownership and fingerprint checks, foreign-file protection, Claude disabled-hook refusal, and exact Codex registration digests. [Migration](../crates/install/src/migration.rs) still handles v2-to-v3 config. These checks operate in the CLI and installer even without a hook. | [Installer tests](../crates/install/src/lib.rs), `recovery_uses_a_crash_released_lock_and_rolls_back_only_matching_snapshots`. [npm installer tests](../crates/install/tests/native_npm.rs), `manifest_and_shims_cannot_substitute_for_matching_release_bytes` and `project_and_npx_setup_keep_hooks_working_after_the_source_is_deleted`. |
| `awb sync`, `awb mode` and roster | [Sync CLI](../crates/cli/src/roster.rs) retains bounded snapshot validation, generation and byte-drift checks and atomic local publication with rollback. [Mode settings](../crates/install/src/settings.rs) allow legacy and shadow. [hook roster](../crates/hooks/src/identity/roster.rs) still has a separate reader and logs comparisons without granting authority. The published enrollment files are distinct from the observational roster. | [Roster CLI tests](../crates/cli/tests/roster.rs), `sync_holds_the_generation_lock_during_fetch`. [settings tests](../crates/cli/tests/settings.rs), `mode_uses_winning_absolute_state_directory_and_rejects_roster_authority`. [identity tests](../crates/hooks/src/identity/tests.rs), `shadow_roster_never_grants_privileges`. |
| `awb share put\|get` | [Share CLI](../crates/cli/src/share.rs) retains Unix private config, R2 URL, transfer size and digest checks, credential and symlink checks, trusted download roots and no-overwrite publication. The CLI uses the [shared path checks](../crates/hooks/src/lib.rs) for credential aliases and protected destinations. It checks the opened source before reading upload data and checks an explicit download path under its resolved parent before saving. | [Route comparison](../crates/hooks/src/runtime_paths/tests.rs), `native_routes_agree_on_workspace_metadata_and_installed_policy`. [Share unit tests](../crates/cli/src/share.rs), `config_and_upload_fixtures_enforce_private_ownership_and_credentials` and `atomic_save_refuses_overwrite_and_preserves_private_mode`. |
| `awb lanes`, `awb prune` | [Repository CLI](../crates/cli/src/repository.rs) reads local Git and GitHub PR data. Prune still previews by default and checks merged state, cleanliness and protected worktrees or branches before apply. | [Repository CLI tests](../crates/cli/tests/repository.rs), `prune_preview_lists_merged_branch_without_removing_it` and `prune_refuses_to_act_when_gh_is_missing`. |
| `awb rules`, `awb status`, `awb workers`, `awb policy check\|schema\|guard` | [Rules diagnostics](../crates/install/src/settings/rules.rs) now read the built-in catalog and the selected compiled inbox mode. Rule dry runs read layered config. [Installer status](../crates/install/src/status/policy.rs) retains dependency and exception diagnostics. [Policy inspection](../crates/cli/src/inspection.rs) validates declarative input or prints guard registration. None of these reads grants a permit. | [CLI settings](../crates/cli/tests/settings.rs), `inventory_reads_selected_compiled_policy_and_returns_real_metadata`. [installer status](../crates/install/src/status/policy/tests.rs), `status_uses_only_verified_installed_rules_and_reports_dependencies`. [CLI inspection](../crates/cli/tests/inspection.rs), `check_uses_advisory_home_and_leaves_state_untouched`. |
| CI decision record | [Owner decisions workflow](../.github/workflows/owner-decisions.yml) now checks native policy-related source paths, `agents.yml`, schema/catalog and renamed-file paths. Its base-branch job reads PR metadata and runs no PR code. It matches `.awb/config.yml` and `.awb.yml` on either side of a rename. | [Workflow tests](../tests/owner-decisions.test.mjs), “native policies, schemas and renamed policy files need a decision record”, “repository policy config requires a decision on either side of a rename” and “an npm version bump alone does not change policy”. |

### 3.6 Harness coverage and public instructions

| Entry point | Current coverage and verification |
| --- | --- |
| Claude Code | [Installer registration](../crates/install/src/registration.rs) matches all PreToolUse calls and adds UserPromptSubmit, Stop and specific PostToolUse matchers for Agent/Task and T3 sends. [Protocol tests](../crates/hooks/tests/protocol.rs) exercise `permission_and_audit`, `claude_prompt_triage` and `non_pretool_and_malformed`. |
| Codex | The same installer registers selected PreToolUse tools plus UserPromptSubmit and Stop, with native trust hashes. Unmatched tools are outside those rules. Opt-in guard registers a wider matcher. Rewrites include an allow response and updated input. See [protocol tests](../crates/hooks/tests/protocol.rs), `selected_home_and_rewrite`, and [CLI guard tests](../crates/cli/tests/guard.rs), `generated_registration_pins_real_hook_scope_role_and_layers`. |
| Antigravity | Opt-in workspace PreToolUse supports allow/deny and input overwrite. Turn evidence comes from native input and T3 since there are no separate prompt, post-tool or Stop registrations. Generic [`--print-config`](../crates/hooks/src/lib.rs) still prints only `run_command`, unlike the installer's broader matcher. [Identity fixtures](../crates/hooks/src/identity/tests.rs) include `antigravity_requires_enrollment_and_a_resolved_writer_tier`. No matcher parity is implied. |
| Copilot | Opt-in workspace shell hooks retain only the operator, Git branch/force-push and policy-error subset. The adapter drops advice and lacks Worker, path, GitHub and Ostrom scope checks. It refuses guard registration. [Protocol tests](../crates/hooks/tests/protocol.rs) include `permission_and_audit` and `non_pretool_and_malformed`. |
| Embedded host | Service, workspace and held-child traits stay library entry points. The contained, delegated and dispatch tests above exercise them with test hosts. There is no production adapter for these effects in this tree. |

The bundled skills still supply instructions that are broader than the hooks.
[Shared AGENTS instructions](../skills/workbench-setup/assets/AGENTS.md)
cover external filing, attachment size and file bodies, visual layout, tool
listing, peer authority, idle compaction and native questions. The hook's
branch, thread-observation, Antigravity-question and footer checks cover only
their documented inputs. [Host ops](../skills/host-ops/SKILL.md) covers thermal
gating, cleanup review and carrying limits into delegations. [Manage lane](../skills/manage-lane/SKILL.md)
covers approval before weakening a spec, relaying amendments, not assuming
extra permission and previewing prune. [Orchestration references](../skills/orchestrate-harnesses/references)
retain the ladder, quota and retry guidance, provider choice, session naming,
CI workflow, and exact-head reporting. The claimed technical guarantees are
the checks named above, such as L3 approval and supported Codex sandbox flags.
[Prompt for decisions](../skills/prompt-for-decisions/SKILL.md) retains native
question and routing guidance. There is no active prose-question Stop classifier.

## 4. Configuration and compatibility

**When a home directory is also a worktree.** A personal config stays in
its original layer. The live repository loader excludes that file and its
hard links for the selected home, an absolute `AWB_HOME` override and the
installation identified by `--workers` at the standard
`.local/state/agent-workbench/workers.json` location. A custom bundle path
does not identify another home. Selecting a bundle leaves identity and audit
storage unchanged. A separate worktree file can still restrict a call.
On Windows, AWB compares the volume and file ID. If it cannot verify that
two files are the same, it validates the worktree file as repository policy.
User-only settings in that file can then block the request in enforce mode.
See [the alternate installation test](../crates/cli/tests/live_policy.rs)
and [the repository loader tests](../crates/install/tests/settings.rs).

| Baseline surface | Current reader and behavior | Verification |
| --- | --- | --- |
| Bundled defaults and user config | [Worker loader](../crates/install/src/settings/workers.rs) still embeds v2 `workers.yml` and reads v3 `$AWB_HOME/config.yml` (default `~/.awb/config.yml`), with pre-marker legacy YAML and operator JSON. [Migration](../crates/install/src/migration.rs) keeps the one-time marker. Decide and the job runner retain separate selected-home and legacy checks. | [Settings tests](../crates/cli/tests/settings.rs), `updated_worker_path_precedence_and_migration_marker_are_read_only`, and [config-home tests](../crates/install/tests/config_home.rs), `external_migration_rejects_writes_before_setup_and_explicit_home_takes_precedence`. |
| Team or personal skill overlays | The same loader still accepts v2 `workers.yml`/`workers.d` and v3 `config.yml`/`config.d`, with fragments restricted to schedules, Manager threads and model pairs. Protection of automation inventory paths does not make those files runtime config. | [Settings tests](../crates/cli/tests/settings.rs), `workers_resolves_selected_home_team_profile_and_inherited_tier_defaults`. |
| Compiled `workers.json` | [Profiles](../crates/install/src/profiles.rs) still writes the compiled JSON bundle. Hooks, one-shot execution, escalation and status read it. Setup preserves normalized shipped and user rules in the base and selected profiles. An explicit base mode controls live evaluation. Existing bundles without a mode retain preview behavior. Worker tier matching and the fallback selection for one-shot execution use [compatibility code](../crates/policy/src/compat/worker.rs). The hook retains its cwd and profile loading in [identity state](../crates/hooks/src/identity/state.rs). | [Identity fixtures](../crates/hooks/src/identity/tests.rs), `explicit_compiled_workers_and_tool_cwd_select_the_admission_profile`. [settings tests](../crates/cli/tests/settings.rs), `inventory_reads_selected_compiled_policy_and_returns_real_metadata`. |
| Repository overlays and typed rules | [Rules CLI](../crates/install/src/settings/rules.rs) composes tightening-only rules and caps from v3 `.awb/config.yml` or legacy `.awb.yml` for previews and live use. Enforced hooks apply repository denials and lower observation limits in memory. Retry targets stay informational. See [installed hook coverage](../crates/cli/tests/live_policy.rs). | [Settings tests](../crates/cli/tests/settings.rs), `typed_rules_resolve_legacy_yaml_and_report_exact_shadowing_locations`, `selected_user_config_is_not_also_a_repository_layer`, and `demo_dry_run_matches_exact_action_and_handles_legacy_repository_configs`. |
| Declarative `agents.yml` | [Schema](../crates/schema/awb.schema.json), [catalog](../crates/resources/catalog.json) and [loader](../crates/policy/src/loading.rs) serve declarative inspection, opt-in guard registration and the typed host APIs. A base `policy.agent_policy` path imports the validated polling preference and digest at setup. It transfers no grants. Role authorization requires the pinned Guard or a host. | [Schema tests](../crates/schema/tests/document.rs), `published_resource_shapes_and_resolved_pairs_match_the_catalog` and `role_category_default_labels_match_the_typed_policy`. [CLI guard tests](../crates/cli/tests/guard.rs), `generated_registration_pins_real_hook_scope_role_and_layers`. |
| `exceptions.yml` and automation inventory | Version-1 exceptions and on-disk claims remain status inputs, with coverage in §3.5. The [automation inventory JSON schema](../skills/orchestrate-harnesses/references/automations.schema.json) remains bundled documentation. There is no native inventory enforcement. | [Bundled skill manifest](../crates/install/public-skills.txt). No automation inventory runtime test applies. |
| Historical JS and Python | `bin/awb.mjs`, `bin/prune.mjs`, skill scripts and `workbench.py` were removed from the source tree. The npm commands still use `bin/native.mjs`. [Reference CI](../.github/actions/js-reference/action.yml) checks out a pinned historical tree for [reference tests](../tests/reference), with no fallback in the installed runtime. | [Layout test](../tests/layout.test.mjs), “source tree has no legacy runtime entry points”. Historical tests verify their reference runtime only. |

## 5. Disposition of baseline discrepancies

### Shared decisions and retained checks

- [Protected roots](../crates/resources/src/protected.rs) are shared. Native
  edits and shell writes draw on the same protected files, lexical path
  normalization and symlink resolution. Git shell aliases resolve from
  the current worktree root, including in linked worktrees. Shell operands
  and globs, patch targets, transfer sources and destinations, and the Linux
  writer require different resolution steps. A lexical match cannot replace
  an open-file identity check or descriptor-relative containment. See §3.1.
- Worker tier matching moved to compatibility code. [Dispatch preparation](../crates/policy/src/builtins/dispatch.rs),
  hook profile loading and one-shot configuration still use caller-specific
  inputs. Claude's PostToolUse response and transcript checks and the two roster
  snapshot readers remain separate. The advisory evaluators share fact
  evaluation while retaining separate visibility checks. The tests in §§3.3
  and 3.5 exercise these paths.
- [Typed fact domains](../crates/policy/src/compat/configured.rs) are shared by
  rule diagnostics and live hook checks. A supplied false value can fail
  a true condition. An omitted fact does not match that condition and a
  potentially stronger rule with missing facts makes the enforcement preview
  report `unenforced`. Only `--fixture demo` preserves historical action-only
  matching. For declarative
  authorization, a required fact must be attested and true. Advice distinguishes
  missing evidence from a false condition. See
  [configured fact tests](../crates/policy/src/compat/configured.rs)
  `resolves_ties_in_input_order_and_distinguishes_missing_from_false`,
  `historical_demo_fixture_matches_by_action_without_supplied_facts`, and
  `routine_intake_uses_first_legacy_deny_and_does_not_infer_unavailable_facts`,
  plus [authorization tests](../crates/policy/tests/enforcement.rs)
  `installer_upgrade_fails_when_a_catalog_fact_or_deployment_authority_is_missing`.

The [authorization API](../crates/policy/src/enforcement.rs) exposes the deciding
source through `authorize_with_finding` and `restrict_workspace_with_finding`.
Layer zero is the base. Later indexes identify restrictions in load order.
The source names the deciding role and field, including inherited denials,
or the catalog or preflight check. A bound false condition returns `Deny`
even if another fact is missing. Missing or stale evidence alone returns
`Ask` on the refusal path. Advice stays unknown for incomplete observations.
The original return types are unchanged. Trusted hosts can implement
`audit_authorization` to receive the [decision](../crates/policy/src/engine.rs)
before any effects. [Service adapters](../crates/policy/src/dispatch.rs)
receive initial checks and their commit handles receive rechecks. The
[Linux executor](../crates/hooks/src/contained.rs) forwards both phases to
the host. Custom workspace executors call
[`AuthorizedWorkspaceInvocation::recheck`](../crates/hooks/src/workspace.rs)
with a fresh invocation while holding containment.

Each finding identifies the phase and the delegation, whole invocation or
zero-based operation being checked. A changed policy can itself stop execution
before another rule runs. In that case the host receives `PolicyChanged`.
`Changed` reports a request or assignment mismatch. An earlier grant does
not imply the batch completed. The callbacks default to doing nothing and
write no logs. Native guard failures and execution outcomes still use the
host's result.

- [Authorization tests](../crates/policy/tests/enforcement.rs) cover layer order
  and ancestor denials with identical reasons
  (`authorization_identifies_inherited_denials_and_redacts_unsupported_input`),
  missing, false, true and stale facts (`overlays_can_restrict_defaults_and_add_conditions`),
  and default sources (`category_default_requires_an_exact_assignment_and_catalog_evidence`,
  `explicit_can_remains_effective_under_a_base_deny_default` and
  `a_writer_default_keeps_inherited_category_denials_and_read_only`).
- [Preflight tests](../crates/policy/tests/restrictions.rs) cover refusal
  and compatibility in `workspace_preflight_exposes_the_decisive_finding`.
  [Dispatch tests](../crates/policy/tests/dispatch.rs) distinguish a forbidden
  deploy from a changed policy digest at admission and commit, with no effects
  or CI retries consumed (`delegated_dispatch_requires_current_authority_and_the_retained_binding`
  and `delegated_dispatch_rechecks_live_authority_inside_the_destination_transaction`).
  [Workspace tests](../crates/hooks/tests/contained.rs) check both phases and
  zero writes after policy drift in `workspace_audits_commit_and_withholds_the_batch_on_policy_drift`.
  [Native session tests](../crates/hooks/tests/delegated.rs) check delegated
  grants and revoked approval in `native_session_edits_and_resumes_after_review`.

### Removed or inactive behavior

- The static inventory and its JS origin are gone. `declarative-guard` now
  appears in the catalog. The three stale IDs were removed
  (`node-runtime`, `ostrom-checkpoint`, `pr-watch-status`). The catalog still
  uses the `worker-automation` ID for two explicitly scoped checks.
- `stop_classifier` and `manager_turn_cap_mode` still validate as legacy
  settings, with no live consumer. The [identity test](../crates/hooks/src/identity/tests.rs)
  `legacy_turn_cap_and_stop_settings_do_not_activate_blocking` checks that
  the turn cap stays advisory and the Stop classifier stays inactive. Setup now describes Stop footer advice and
  GitHub polling advice accurately. Exceptions remain status-only.
- The roster remains observational. The legacy `routing` key still holds
  tier fallback lists and Chief/failover objects. See §4 for the explicit
  import path between agent policy and the compiled hook settings.

### Remaining coverage limits

- Antigravity's generic matcher, Copilot's shell subset and Windows share
  behavior remain as described in §3. Direct CLI checks apply at their own
  entry points. See §3.5 for the paths covered by the decision record check.
- `chief-inbox` still means advice on routine intake and a separate hard
  queue requirement. The Rust Chief intake still excludes direct `handover`
  admission. Escalation footer time still relies on send-time stamping for
  minute precision. Dispatch model defaults still precede the model check,
  and differing Worker effort is advisory. §§3.3–3.4 link the relevant
  fixtures.

## 6. Changes since the baseline

### Which rules apply

- `policy::engine` resolves denial before approval, rewrite and allow. Warnings add context and cannot authorize a request. The first finding of equal priority explains the result. Competing replacements must agree. The hook composes changes to independent members of a batch into one replacement and withholds it when any member is denied.
- Full authorization bounds every role to its authenticated assignment. An explicit `can` for the same resource type and action takes precedence over a base allow default, even outside that grant's selector. Explicit denials follow descendants. An additional policy layer can restrict access. It cannot set an allow default. See [role defaults](../website/docs/policy-hooks.md#role-defaults).
- A Manager can delegate a specific assignment without permission to perform its actions. The first independently approved Worker needs its own authority inside that assignment. A subsequent handoff must narrow or preserve the inherited ceiling. Ancestor denials, read-only restrictions, applicable conditions and shared usage limits still apply.
- `policy::compat` interprets existing configuration for dry runs, live typed preflight, escalation and Worker matching. A dry-run answer cannot approve a real operation. Existing `workers.json` and `agents.yml` serve distinct callers. Installing one does not silently enable the other.

### Inventory and older installations

The v0.6.0 package predates `policy.rule_mode`, `policy.agent_policy`, live
typed enforcement, and the built-in `inbox-delivery` check. Use `awb --version`
and `awb rules show configured-rule` to check the installed binary before
following these steps. If the rule is missing, leave both keys out and consult
the installed version's `awb rules test --help` for available dry runs.

1. Inspect existing settings with `awb rules test --action schedule.write
   --facts '{"scheduleOperation":"delete"}' --repo . --show-origin`.
   The preview reads source files. It cannot confirm installed coverage.
2. Set `policy.rule_mode: enforce` in the trusted v3 base to enable
   restrictions. Recompile with `awb install`. Check `awb rules show
   configured-rule` and `awb rules show github-polling` for compiled modes.
   Confirm the required harness matcher is installed and trusted. Policy
   reads and hook registration are separate steps in diagnosing a missing
   block. No mode activates the optional Guard or authorizes a new role.
3. To back out, set the base mode to `preview` and recompile. Revert the
   operator import separately to restore the default polling warning.
   Repository changes apply on subsequent covered events without rebuilding.
   The [upgrade guide](../website/docs/upgrade-rollback.md) covers recovery.

An enforced hook blocks unreadable event input, unidentified tool requests
and invalid live policy on covered paths. A corrupt bundle or invalid mode
also blocks unidentifiable requests. With a valid preview configuration or
no installed bundle, the ordinary malformed-input path retains its prior error receipt. Guard
and Copilot use their own refusal protocols. A missing registration, absent
bundle or failed hook process requires native controls. The invocation
record identifies the compiled bundle revision when available. A typed rule
block uses `configured-rule`, and the hook response supplies a safe identifier
or ordinal. Repository rule IDs and rationales stay out of the live reply.
The bundle digest excludes the mutable repository overlay. Reconstructing
a decision requires the worktree policy at the time, plus the request facts.

The Linux job runner now uses the same read-only database checks as the hook.
Its query returns only the parent relationship, parent ID, provider instance,
model and a deletion flag. It omits the project ID and other lineage fields.
It refuses an ambiguous, deleted, malformed or self-parented thread and an
unsafe database or journal path. An ambient thread ID remains local evidence.
Existing registration and execution checks still apply. After admission,
the hook evaluates the registered Worker shell request under the active
typed rules before execution. The hook cannot consume a job claim.

An optional logger installed by the old setup script can be removed explicitly
with `awb ops thermal uninstall` when the unit is unchanged. Installation refuses
to replace an older or customized unit in place.

`awb rules list` and `show` use `policy::builtins`. The JSON origin changes
from `policy-hook.mjs` to `policy::builtins`. Inspect every check under a rule ID.
For example, `chief-inbox` distinguishes advice about the message from the
queue requirement. The workspace preflight appears as `declarative-guard`.
Three historical entries without active native checks disappear from the list
(`node-runtime`, `ostrom-checkpoint` and `pr-watch-status`). An unknown rule ID
returns an error. Update tooling that filters by origin or indexes a fixed row.

Both npm commands continue to launch the native binary. Historical JavaScript
implementations come from a pinned Git checkout in CI only. They are absent
from the current runtime and are never an execution fallback. Existing scripts
that call source files directly should use `awb` or `agent-workbench`.

### What counts as completion

A preflight decision describes the request before the harness acts. A contained
writer checks the actual workspace and reports completed writes. It can fail
after changing part of a file. A service must check authority again at commit
and return a receipt. A lost response leaves the outcome unknown. Reconcile the
workspace or destination record before resubmitting any operation whose effect
may already have occurred. See [dispatch tests](../crates/policy/tests/dispatch.rs)
`dispatch_leaves_unknown_outcome_with_ci_and_does_not_repeat_it` and
`delegated_dispatch_waits_for_destination_reconciliation_after_a_partial_batch`.
