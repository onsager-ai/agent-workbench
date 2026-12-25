# Rust runtime parity

The reference is AWB v0.4.0 at `8fad6ff9`. This list covers the 40 runtime
entry points and modules under `bin/` and the two public skills' `scripts/`
directories. It excludes vendored libraries and development tools.

**0/40 verified.** Rust code and fixtures alone do not establish parity.
Each planned row names the behavior to verify against the reference. Mark it
done with a link to passing evidence for the Rust executable, or dropped with
the reason for intentionally retiring that behavior. Keep the reference
available until the single cutover is verified.

## bin

| Source | Rust area | Status | Required evidence |
| --- | --- | --- | --- |
| awb.mjs | cli, install | planned | Both npm names, version, help, fresh install and one-shot setup work from packed artifacts. |
| prune.mjs | cli/repository | planned | Standalone prune options and exit codes match the command. |

## skills/orchestrate-harnesses/scripts

| Source | Rust area | Status | Required evidence |
| --- | --- | --- | --- |
| denial-metadata.mjs | hooks/audit | planned | Same rule, severity, outcome and explanation for each denial. |
| hook-audit.mjs | hooks/audit | planned | Match event order, redaction, policy identity and required receipt failures. |
| operator-invocation.mjs | hooks/shell | planned | Run operator fixtures through native registrations, including aliases and recovery. |
| policy-hook | install/registration | planned | Replace owned entry points and recover from interrupted replacement. |
| policy-hook.mjs | hooks | planned | Compare real harness envelopes, batches, denials, updates, advisories and lifecycle events. |
| protected-paths.mjs | hooks/shell | planned | Exercise aliases and direct edits of protected state on each platform. |
| roster-identity.mjs | hooks/identity | planned | Check current, stale, unknown and ambiguous callers against the same roster snapshots. |
| wb-msg-signing.mjs | hooks/identity | planned | Verify cross-runtime messages with existing key material in fixtures. |
| worker-context.mjs | hooks/identity | planned | Resolve parent and child roles, restrictions and approvals independently. |

## skills/workbench-setup/scripts

| Source | Rust area | Status | Required evidence |
| --- | --- | --- | --- |
| chief-routing.mjs | cli/report, hooks/identity | planned | Compare coordinator routing, direct sends and authorized failover with mandatory audit. |
| claude-hook-matchers.mjs | install/registration | planned | Preserve matchers and unrelated Claude hooks during repeat setup and uninstall. |
| cli.mjs | cli | planned | Compare command options, home selection, diagnostics and exit codes. |
| config-migration.mjs | install | planned | Import legacy values once, preserve conflicting files and recover on interruption. |
| config-source.mjs | install/settings | planned | Reject unsafe paths, duplicate keys and invalid layers with source attribution. |
| decide.mjs | cli/decide | planned | Compare decision configuration, response handling and secret redaction. |
| escalate.mjs | cli/report | planned | Match formatted messages, recipients and refusal cases without sending. |
| lanes.mjs | cli/repository | planned | Compare worktree and pull request inventory including partial failures. |
| launchers.mjs | install | planned | Check PATH ownership, aliases, cache removal and a second prefix. |
| operator-command.mjs | install, hooks/shell | planned | Compare protected and read-only invocations against the operator command suite. |
| operator-upgrade.mjs | install/upgrade | planned | Upgrade a prior installation with pinned artifacts and reject mismatched bytes. |
| ops.mjs | cli/ops | planned | Compare job dispatch and error codes. |
| policy-exceptions.mjs | install/status | planned | Report scope, expiry and consumption without changing claims. |
| policy-resolver.mjs | install/settings | planned | Compare resolved values, origins and precedence for each supported layer. |
| prompt-triage.mjs | cli/report | planned | Compare local session filtering and output without leaking private prompts. |
| prune.mjs | cli/repository | planned | Protect active, dirty and unmerged worktrees and handle renamed branches. |
| repository-config.mjs | install/settings | planned | Exercise canonical roots, trust, limits and invalid repository overrides. |
| roster-sync.mjs | cli/roster | planned | Compare accepted snapshots, rejection, status and interrupted writes. |
| rule-dependencies.mjs | install/status | planned | Warn only for enabled rules with missing tools. |
| rules-inventory.mjs | install/settings | planned | Compare rule IDs, list and detail output against the shipped inventory. |
| rules-test.mjs | install/settings | planned | Match dry runs and confirm that no policy or claims change. |
| run-once.mjs | cli/ops | planned | Race two claimants and check bounded execution, failure and recovery. |
| share.mjs | cli/share | planned | Verify upload and download metadata, digest checks and credential handling. |
| shared-config.mjs | install/settings | planned | Compare effective profiles and settings across shared and user layers. |
| thermal | cli/ops | planned | Compare admission and exit behavior with synthetic sensor data. |
| typed-rules.mjs | install/settings | planned | Compare accepted types, invalid values and dependency handling. |
| upgrade-journal.mjs | install/upgrade | planned | Interrupt each write boundary and verify restoration and drift checks. |
| workbench.mjs | install | planned | Exercise setup, trust, update, status, personal skills and scoped uninstall. |
| workbench.py | install | planned | Demonstrate safe transition from pre-Node launcher ownership. |

## New behavior beyond v0.4.0

Track the new authorization path separately. A valid declaration alone
cannot authenticate an assignment. Verify that an authenticated dispatcher
can assign an independently authorized writer, that explicit denials survive
delegation, and that the executor enforces scope through the actual effect.
Reject unsupported operations before any member of a batch executes.

Platform-specific package checks cover only the named platform packages.
Verify the public `@onsager/awb` install and one-shot flows separately, including
disabled lifecycle scripts and missing optional dependencies, before switching
the release workflow.
