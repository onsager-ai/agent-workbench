# A single AWB configuration schema

AWB would use YAML for authored settings, a separate file for the decision API key,
and generated state for hooks. This proposal covers the configuration inputs below.
The exception and automation registries keep their own formats and locations.

## Current configuration

| Path | Format | Reader | Contents |
| --- | --- | --- | --- |
| `skills/orchestrate-harnesses/workers.yml` (installed under `~/.agents/skills`) | YAML v2 | Setup and the Worker bundle loader | Shipped defaults, tiers, ladder, policy, profiles and profile selection. [workers.yml:1–89](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/workers.yml#L1-L89) [workbench.mjs:1366–1379](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1366-L1379) |
| `~/.agents/skills/<personal-skill>/workers.yml` and `workers.d/*.yml` | YAML v2 | Setup and the Worker bundle loader | Personal or team overrides. Sorted fragments contribute schedules, Manager threads and Manager model pairs, with duplicate identities rejected. [workbench.mjs:710–766](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L710-L766) [workbench.mjs:1447–1479](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1447-L1479) |
| `$XDG_CONFIG_HOME/agent-workbench/workers.yml` (default `~/.config/agent-workbench/workers.yml`) | YAML v2 | Setup, `awb workers` and source rule inspection | Machine-specific overrides. The loader strips user typed rules from the generated bundle after checking them, so they remain available to rule inspection. Setup honors an absolute XDG path for the real home. [workbench.mjs:790–810](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L790-L810) [workbench.mjs:1384–1387](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1384-L1387) [workbench.mjs:1465–1471](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1465-L1471) [workbench.mjs:1606–1610](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1606-L1610) |
| `~/.config/agent-workbench/operator.json` | JSON | Setup via `readOperatorConfig` | `personalSkill` selects the installed skill. The old `thermalHosts` key is rejected with instructions to move it to `policy.one_shot_thermal_hosts`. [cli.mjs:13–15](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/cli.mjs#L13-L15) [cli.mjs:72–93](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/cli.mjs#L72-L93) [workbench.mjs:1370–1376](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1370-L1376) |
| `~/.config/agent-workbench/decide.json` | JSON | `awb decide` | `endpoint`, `model` and inline `api_key`. The POSIX check rejects group or other permission bits and tells the user to use mode 0600. Windows skips the mode check. [decide.mjs:25–49](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/decide.mjs#L25-L49) [decide.mjs:122–136](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/decide.mjs#L122-L136) |
| `<worktree>/.awb.yml` | YAML v1 | Repository loader, typed rule inspection and the repository policy resolver | `rules` entries target existing IDs with a stricter or equal decision. `policy.max_auto_rework` can lower an explicit upstream limit. The hook's repository dispatch check is best-effort observation. [repository-config.mjs:76–121](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/repository-config.mjs#L76-L121) [repository-config.mjs:180–221](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/repository-config.mjs#L180-L221) [typed-rules.mjs:172–200](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/typed-rules.mjs#L172-L200) [policy-resolver.mjs:27–71](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/policy-resolver.mjs#L27-L71) [rules-test.mjs:70–80](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/rules-test.mjs#L70-L80) [policy-hook.mjs:1680–1695](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1680-L1695) |
| `~/.local/state/agent-workbench/workers.json` | Generated JSON | Hooks via `--workers`, and setup status | Resolved base and profiles, selection and protected personal policy paths. Install publishes the bundle as a managed file. Status compares the stored hash and the current sources to detect changes or a stale bundle. [cli.mjs:13](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/cli.mjs#L13) [workbench.mjs:1379](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1379) [workbench.mjs:1474–1483](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1474-L1483) [workbench.mjs:2618–2656](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L2618-L2656) [workbench.mjs:2720–2740](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L2720-L2740) [policy-hook.mjs:1479–1484](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1479-L1484) [policy-hook.mjs:1952–1989](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1952-L1989) [policy-hook.mjs:2556](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L2556) |

The setup state path is fixed relative to the selected home. Hook denial and Manager
state use `AGENT_WORKBENCH_STATE_HOME`, then `XDG_STATE_HOME`, then `~/.local/state`,
with an `agent-workbench` suffix. [cli.mjs:13](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/cli.mjs#L13)
[workbench.mjs:1350–1361](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L1350-L1361)
[policy-hook.mjs:1614–1625](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1614-L1625)
[policy-hook.mjs:1715–1732](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1715-L1732)

## Proposed schema

Use `$XDG_CONFIG_HOME/awb/config.yml` for user settings (default
`~/.config/awb/config.yml`), `config.yml` for the shipped base, and `config.yml`
plus `config.d/*.yml` in the selected personal or team skill. A Git worktree may
use the repository subset of the same schema at `<worktree>/.awb/config.yml`.

This outline inventories the keys. Braces in comments name existing child keys.
Omit unused settings. `version: 3` identifies the proposed shared format.

```yaml
version: 3
personal_skill: example-team         # operator.json personalSkill
decide:
  endpoint: https://example-api.invalid/v1/messages
  model: example-model
  api_key_file: decide.key           # decide.json api_key moves into this file

# The remaining Worker v2 keys keep their paths and value shapes.
defaults: {}                         # effort, timeout_s, budget_usd
tiers: {}                            # each name maps to a tier record or null
# Tier keys: harness, model, effort, timeout_s, budget_usd, claude_route,
# weekly_brake_percent, opt_in, provider, options, access, isolation, stamp
ladder: []                           # entries: level, tiers, approval, start_for
routing: {}                          # task-kind routes and chief route
profiles: {}                         # each name overlays defaults, tiers, ladder, routing, policy
profile: null                        # default profile
select: []                           # entries: path, profile
policy:
  max_auto_rework: 2
  thread_limits: {list_limit: 25, read_limit: 20, run_limit: 3}
  context: {}                        # max_tokens, gateway_window, codex_window,
                                     # manager_window, worker_window, manager_models
  stop_classifier: null              # or {url, model}
  browser: {}                        # profiles.<name>.urls
  schedules: []
  manager_models: []
  manager_threads: []
  observer_threads: []
  manager_model_pairs: []
  one_shot_jobs: []
  one_shot_thermal_hosts: []          # also the destination for obsolete thermalHosts
  chief_pm:                          # optional
    environment: example-environment
    thread: example-thread
  prompt_triage: false
  inbox_intake: false                # or {coordinator: {environment, thread}}
  manager_result_checkpoint: false
  rules: []                          # repository .awb.yml rules move here
```

Worker keys come from the loader schema and shipped defaults.
[workbench.mjs:128–129](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L128-L129)
[workbench.mjs:404–589](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L404-L589)
[workers.yml:1–89](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/workers.yml#L1-L89)

Resolve settings in this order.

1. Shipped base → team skill → user. Read `personal_skill` from the user file
   first to locate the team skill. Only the user layer accepts `personal_skill`
   and `decide`.
2. Apply the selected profile to that merged base. The first `select` path that
   contains the working directory wins. Otherwise use `profile` or the base if
   it is null. Preserve the existing restrictions on profile keys.
3. Apply the repository restrictions to the effective settings for that working
   directory. Keep repository settings out of the shared Worker bundle.

Mappings merge recursively, lists replace, and a null tier removes that tier from
the resolved config. Positive `policy.thread_limits` merge by minimum, including
across the profile overlay. Team fragments retain the three additive policy lists
and duplicate checks described above. Typed rules retain their separate composition
by ID. The base supplies the rules and the user may add rules or tighten decisions
while preserving inherited matches. Team files and profiles cannot supply rules.
[workbench.mjs:363–389](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L363-L389)
[workbench.mjs:600–606](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L600-L606)
[workbench.mjs:748–843](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/workbench.mjs#L748-L843)
[typed-rules.mjs:172–205](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/typed-rules.mjs#L172-L205)

## Repository restrictions

Read only from the canonical Git worktree. Keep the existing 64 KiB limit,
regular-file check and source locations in errors. Reject symlinks at both
`.awb` and `config.yml` to keep the lookup inside the worktree.
[repository-config.mjs:124–221](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/repository-config.mjs#L124-L221)

| Allowed key | Acceptance rule |
| --- | --- |
| `version` | Must be 3. Metadata only. |
| `policy.rules` | A list of unique IDs. For an inherited ID, accept exactly `{id, decide}`. Keep the inherited match and rationale and require `allow ≤ ask ≤ deny`. For a new ID, accept a full typed rule `{id, action, when, decide, reason}` with `decide: deny` and a supported action and conditions. Append it to the matching set, where the strictest matching decision wins. Empty lists preserve inherited rules. |
| `policy.max_auto_rework` | Nonnegative safe integer no greater than the resolved profile's cap. Zero disables automatic rework. |
| `policy.thread_limits.{list_limit,read_limit,run_limit}` | Positive safe integers no greater than their effective upstream caps, including the hook's built-in ceilings. Omitted fields inherit. |

Equal limits and decisions are valid. All other keys and null values fail
validation. This includes model and routing settings, profile selectors, secrets,
exceptions, and includes. Also reject duplicate keys, aliases, attempts to
replace a rule match, and attempts to raise a cap. Report the file, line, column,
key and reason, for example `.awb/config.yml:4:20: policy.max_auto_rework exceeds
the effective cap of 2`. Reject the entire repository layer on error. At an
enforcement entry point, an invalid file blocks the action governed by that layer.
An absent file uses upstream policy.

Keep the existing typed rule rollout state during the path migration. Any later
enforcement uses the existing guard plus the repository restriction. Repository
rules grant no authority, and `ask` requires an adapter that can deliver approval.
[typed-rules.mjs:210–257](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/typed-rules.mjs#L210-L257)
[policy-hook.mjs:1680–1695](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1680-L1695)

## Decision API key

`decide.api_key_file` defaults to `decide.key` beside the user config. Resolve
relative paths from that directory. An absolute path also works. Read the key only
when `awb decide` needs it or when migrating a legacy credential. On POSIX, check
the opened file is a regular file owned by the current user with exactly mode
0600 before reading it. On Windows, check for a regular file and document how
users must set an owner-private ACL. POSIX mode bits do not validate Windows ACLs.
Reject an empty key and permit one trailing line ending. Keep endpoint validation.

Never include key bytes in YAML, generated state, arguments, status, migration
output or errors. Migration uses private staging files. Errors name the affected
path and the correction, without echoing config source or provider response bodies.

## Upgrade and rollback

- In the compatibility release, `awb install` and `awb update` convert legacy
  user files as one operation. Read the Worker override from its current XDG
  path and read the two JSON files from their fixed home paths. Validate each
  input before publishing anything. Publish the key before the YAML that
  references it, using atomic writes. Report paths and counts, never values.
- Read the new format first. Before the first conversion, import missing sections
  from valid legacy input and keep identical values once. Stop on overlapping
  differences, a different existing key, or invalid or incomplete legacy
  credentials. Name the conflicting keys or paths and leave files intact. A
  key file left by an interrupted run can be reused if its contents and
  permissions match. A published config with a missing key requires repair.
  Record completed conversion in state retained across uninstall so rollback
  copies cannot refill intentionally deleted settings. During this release, warn when reading
  a legacy path. The following release drops the old readers.
- Team and repository maintainers commit the path renames in their own source
  trees. Install/update reads the old team layout with a warning until then.
  Repository conversion is a worktree change: move `rules` under `policy` and
  update `version`. In those scopes, either use the new files or fall back to the
  old layout as a whole. If both exist, accept equivalent normalized settings
  with a warning and require the maintainer to resolve differences. Never
  satisfy an error in a new file by silently loading the old one.
- Move state to `$XDG_STATE_HOME/awb` (default `~/.local/state/awb`). Keep
  `AGENT_WORKBENCH_STATE_HOME` as the higher-priority parent for real-home
  installs. Preserving the variable avoids breaking existing service
  environments. Explicit `--home` uses that home's default state path.
- Pause affected harness sessions and AWB state writers for the cutover. Under
  the install lock, stage ownership records and copy durable hook state,
  including enrolments and consumed claims, before changing hook commands.
  Check both legacy roots if setup and the hooks used different locations.
  Stop on differing durable state already at the destination.
  Generate and validate the new `workers.json` first. Retain the old state and
  bundle until setup has committed the new hook paths and trust records.
  Failure restores the previous registration. For legacy registrations, the
  compatibility hook uses the explicit old `--workers` path and legacy state
  resolution. Protect both path sets. Resume only with the new registrations.
  Use `awb status` and existing hook audit events to verify the cutover before
  resuming work.
- `awb uninstall` removes the managed installation using its new ownership
  record and keeps authored config and the key. To downgrade, quiesce writers,
  uninstall with the new release, restore the legacy layout and compatible state,
  and reinstall the older release. Preserve claims consumed since cutover or
  disable affected one-shot grants before resuming. Legacy credentials retained
  for rollback must stay private. Later releases stop reading old files and leave
  deletion to the operator or source owner.

## Implementation PRs

1. Shared loader and schema. Cover scoped validation, profile selection,
   tighter-only composition and secret loading. Exercise examples from v1 and v2
   in GitHub-hosted CI.
2. Install/update migration. Cover repeat runs, conflicts, interrupted writes,
   invalid credentials, uninstall and downgrade. Preserve existing paths until
   the hook cutover is available.
3. Hook and state paths. Update registrations, trust hashes, protected paths and
   every state reader and writer together. Verify the old and new paths through
   the existing hook and install checks. Requires Chief of Staff merge approval.
4. English and Chinese docs site updates. Document the shared schema, the
   repository subset, credential setup and upgrade and downgrade steps.

## Open questions

- Should repository-authored rules enforce immediately? Keep the current
  observation behavior for the compatibility release and approve enforcement
  separately for each supported action.
- Should automatic migration touch version-controlled inputs? Keep path
  renames in maintainer-owned commits so users can review and roll them back.
- Should Windows require ACL verification by AWB? Start with documented private
  ACL setup and defer automatic ACL verification until it can be tested across
  supported Windows installations.
