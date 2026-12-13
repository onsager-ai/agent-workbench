# Tool, policy, and cost lineage

Decision 3929 approved tracking an additional objective alongside existing AWB goals. Link tool calls and policy outcomes to metered inference so that spend can inform a work decision. This supports Learning O5 by tying spend to verified outcomes.

AWB owns harness IDs and the baseline. Semon owns verified joins. Ostrom owns work and goal IDs and the decision receipt.

Under decision 3929, AWB and Semon agree on a stable, documented v0.3.4 format for metadata that AWB emits for every hook and rule event. It includes the harness and session, tool and namespace, lane, policy revision, and T3 environment, thread, and run IDs where known. The native tool call ID and the hook invocation ID are separate fields. The format explicitly marks missing identifiers and excludes content.

## Release and measurement schedule

All times are UTC. Dates are in 2026 unless specified.

| Time | Requirement |
| --- | --- |
| December 19, 12:00 | Freeze the v0.3.4 artifact and matcher manifest by release SHA and per-harness digest. |
| December 20, 12:00 | Fleet completes an isolated upgrade to the frozen release SHA, verifies it, rolls back, and upgrades again to the same SHA. Verify the contract on the frozen artifact and complete the joint synthetic case. |
| December 20, 18:00 | AWB completes the seven-day baseline before activation, using Semon and native metadata under the frozen scope. The baseline covers December 13, 12:00 through December 20, 12:00 and is currently unmeasured. |
| December 20, 23:00 | Fleet has the frozen v0.3.4 release active on all three hosts. |
| December 21, 00:00 to December 28, 00:00 | Measure the fixed cohort, inclusive at the start and exclusive at the end. A rollout delay leaves this window fixed. |
| January 19, 2027, 23:00 | Complete independent joint reproduction and record the decision. |

Keep the rehearsal isolated from the baseline and complete both before activation. Obtain Chief of Staff approval before releasing and separate Chief of Staff approval before rolling out.

## Key results

- **KR1.** At least 95% of independently observed, distinct eligible native tool calls resolve uniquely to both the source invocation and its metered inference. The denominator includes allowed, blocked, and unmatched calls. Use native IDs to resolve calls without guessing from timestamps. The first signal is due December 22, 00:00.
- **KR2.** At least 95% of fired rule outcomes trace to the originating call and the exact policy revision. Use shared IDs and the policy digest so the trace can be reproduced without text. The first signal is due December 23, 00:00.

The first signals come from daily rollups and are uncalibrated. Use only source metadata, leave missing fields unknown, and use only IDs supplied by the source. Count an inference cost once when it fans out to multiple events. Count cases affected by matcher changes as misses and keep them in the denominator. Missing or late evidence fails the applicable requirement. An empty denominator is unverified. Report missing, ambiguous, unpriced, and out-of-scope records separately by host and harness.

## Outcome and spend

Duhem QA independently reproduces the joint trace on real cohort evidence, from tool call through rule outcome and metered inference to one cost-backed decision to continue, change, or stop. Record one decision in Ostrom, credit all contributors in that record, and count it once toward Learning O5.

Monitor spend per verified completed AWB goal against the baseline, with a target of no increase and no spend cap. Flag a missing denominator or any change in coverage.
