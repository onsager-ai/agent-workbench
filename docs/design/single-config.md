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

The generated `workers.json` stays under `.local/state/agent-workbench` in the
selected home. Hook denial and Manager state keep their existing parent lookup
(`AGENT_WORKBENCH_STATE_HOME`, then `XDG_STATE_HOME`, then `~/.local/state`) with
the `agent-workbench` suffix. Keeping state under `agent-workbench` and putting
authored settings under `awb` is an accepted naming tradeoff.
[cli.mjs:13](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/cli.mjs#L13)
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
Identity checks around open catch persistent swaps, but a transient parent
directory swap between path lookups can still pass because Node lacks
dirfd-relative open. This residual race is accepted: an attacker needs write
access to the worktree, and repository config only tightens policy. Windows
opens without `O_NOFOLLOW` and relies on the same identity checks.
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
the effective cap of 2`. Reject the entire repository layer on error. An absent
file uses upstream policy.

Repository rules are observation-only in the first release. `awb rules test`
runs a dry run and the dispatch hook records `would-deny`. Enforcement requires
separate approval for each action and must preserve the existing guard. Repository
rules grant no authority, and `ask` requires an adapter that can deliver approval.
[typed-rules.mjs:210–257](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/workbench-setup/scripts/typed-rules.mjs#L210-L257)
[policy-hook.mjs:1680–1695](https://github.com/onsager-ai/agent-workbench/blob/6f6dd48b2fc66e8c3b8128ec71a5a1735079cc01/skills/orchestrate-harnesses/scripts/policy-hook.mjs#L1680-L1695)

## Decision API key

`decide.api_key_file` defaults to `decide.key` beside the user config. Resolve
relative paths from that directory. An absolute path also works. Read the key only
when `awb decide` needs it or when migrating a legacy credential. On POSIX, check
the opened file is a regular file owned by the current user with exactly mode
0600 before reading it. On Windows, check only that the key is a regular file.
To make it owner-private, open the file's Properties → Security → Advanced,
disable inheritance, and keep access only for the owning account. Automatic ACL
verification is deferred.
Reject an empty key and permit one trailing line ending. Keep endpoint validation.

Never include key bytes in YAML, generated state, arguments, status, migration
output or errors. Migration uses private staging files. Errors name the affected
path and the correction, without echoing config source or provider response bodies.

## Upgrade and rollback

- `awb install` and `awb update` convert only user-owned `workers.yml`,
  `operator.json` and `decide.json` into `~/.config/awb/config.yml` (or its XDG
  location) and `decide.key`. Read the old Worker override from its XDG path
  and the JSON files from `~/.config/agent-workbench`. Validate before writing.
  Prefer the new config and import missing sections on first conversion. Report
  conflicts or invalid credentials by path and leave files intact. Write the
  key before its YAML reference using atomic writes. Reuse a key left by an
  interrupted write only when contents and permissions match. A published
  config with a missing key requires repair. Record successful conversion
  across uninstall so stale files cannot refill settings the user later removes.
- Maintainers rename version-controlled inputs in their own commits. For
  `.awb.yml`, move `rules` under `policy` and update `version` as part of the
  rename. For team skills, rename `workers.yml` and `workers.d/` to `config.yml`
  and `config.d/`. Read old paths with a warning for one release. Choose one
  layout per scope, prefer the new layout when both normalize to the same
  settings, and report conflicts or errors in new files.
- `awb uninstall` keeps authored config and the key. To downgrade, uninstall
  with the new release, restore the legacy config files and reinstall the older
  release. Keep legacy credentials private. Maintainers can revert their own
  renames if they still need to support the older release.

## Implementation PRs

1. Shared loader and schema. Cover scoped validation, profile selection,
   tighter-only composition and secret loading. Exercise examples from v1 and v2
   in GitHub-hosted CI.
2. Install/update migration. Cover repeat runs, conflicts, interrupted writes,
   invalid credentials, uninstall and downgrade.
3. Repository hook path. Update the repository reader used by `policy-hook.mjs`
   from `.awb.yml` to `.awb/config.yml` and add the new protected-path entry.
   Hooks continue reading the same generated `workers.json`. Exercise the path
   and its one-release compatibility in CI. Requires Chief of Staff merge approval.
4. English and Chinese docs site updates. Document the shared schema, the
   repository subset, credential setup and upgrade and downgrade steps.

## Decisions

The owner made four decisions on 2026-12-11.

- Keep the existing state paths and generated `workers.json`, accepting the
  `awb` config and `agent-workbench` state directory names.
- Observe repository rules in the first release and approve enforcement later
  for each action separately.
- Convert only user config-home files automatically. Maintainers rename tracked
  files, and readers warn on old paths for one release.
- Check only that the Windows key is a regular file. Document owner-private
  permissions and defer automatic ACL verification.
- Accept the residual transient parent-directory swap race in repository config
  reads because an attacker needs worktree write access; Node lacks dirfd-relative
  open. Owner decision, 2026-12-11.
