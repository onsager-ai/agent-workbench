# Role advisories

This Rust workspace implements a standalone advisory command and a managed consumer. It is separate from the installed npm CLI. No agent, online service, workspace checkout or Markdown file is needed to use the built local binary.

An existing view can tell a coordinator which items need attention. The rule describes what to show. It cannot request a read, update a task, grant permission, transfer ownership or run a command.

```yaml
agents:
  coordinator:
    rules:
      late-work:
        resource: objectives
        when: [open, overdue]
        warn: Check what is blocking delivery.
```

The author chooses the rule name. The source defines the facts. Here the board reports whether each objective is open and whether the known deadline is strictly before the observation time in UTC. An absent deadline means the source must omit the fact. For a build, the same syntax can select `$task.build` and check `[failed, runner-lost]`. A CI adapter supplies those facts for one attempt. A reminder does not authorize a retry.

## Standalone

Use the Rust binary named `awb` from this workspace. The following example assumes a fresh absolute `AWB_HOME` dedicated to local use. The default is the current user's `.awb` directory. Run these commands from the directory containing the [example files](../crates/cli/fixtures).

```sh
awb policy preview rules.yml observations.json
awb policy approve 1 DIGEST_FROM_PREVIEW
awb policy apply 1 observations.json
awb policy inspect observations.json
awb policy history
```

Preview accepts an agents-only document in YAML or JSON. From a multi-role file it selects, validates and saves only the role bound to the local view. Other roles need no local source access and remain outside this history. It records a candidate and returns its numeric revision, digest, settings and findings. The digest covers the base, rule set, scope, role and supported source names and facts. Approval selects that exact candidate. Apply checks the current base and context again. Inspection uses fresh observations. Neither observations nor findings are saved to the local history. After another change, `awb policy rollback 1 observations.json` previews a new revision with the old rules. Approve and apply that new revision to complete rollback.

The OS account owns this local history. Each active history belongs to one scope and role. Use a separate AWB home for another view. The digest detects edits to reviewed content. It is not a signature. Local approval applies only to advice. It cannot change other policies or managed settings.

## Inputs and results

The [example context](../crates/cli/fixtures/observations.json) contains a stable scope identifier, a role, a map of resource names to supported Boolean facts, and observations from an already authorized view. Bind the scope to the actual view. Distinct boards must have different scope identifiers even if they use identical aliases and facts. Supply a `denied` array of resource names when a read restriction applies. The CLI suppresses all details for a denied view. The caller must establish visibility, resolve scope and role, and supply trustworthy current values. A file cannot authenticate its author. Use a separate observation for each visible item. Set `current` to false for stale assignments and conflicting bindings. Set `held` to false for domains without holds.

| Inputs | Outcome |
| --- | --- |
| All required facts true on the same current item | `matched` with literal warning text |
| Same match on a held item | `held` without advice |
| Complete current evidence with a false condition | `clear` |
| Missing required fact, stale item or repeated item identity | `unknown` without advice |

The examples produce one match for A, a hold for B, clear results for C and D, and unknown results for E through G. E lacks a fact. The adapter marks both F (stale) and G (conflicting bindings) as noncurrent. The parity test also gives G two conflicting current observations. Render only matched warnings as reminders. An empty input means no observations were supplied, and cannot prove that no work is overdue.

## Managed

The embedding application authenticates the publisher, authorizes the target and supplies the current time, role, source bindings and visible observations. It retains one `ManagedConsumer` per target. The consumer validates the [publication](../crates/cli/fixtures/publication.json) against the scope, loaded revision and effective time. It reports a successful load with the scope, revision, first application time and result. Target identity belongs to the authenticated channel. The publisher validates all roles against their sources and owns approval and history. Each target checks only its own role against its authorized sources. Offline, show the last loaded revision as stale. Restore earlier settings through a new approved publication.

The managed consumer is in memory. Its host must establish the latest approved publication on restart. The `managed` example reads a synthetic JSON envelope from stdin and prints findings and a receipt for integration checks. Its input supplies the clock and identity for that example only. It does not connect to a production service or establish trust.
