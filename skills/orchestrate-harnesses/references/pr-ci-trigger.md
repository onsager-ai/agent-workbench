# Missing pull request CI trigger

The branch Worker owns trigger verification and authorized recovery. After opening a PR or pushing its head, verify with a bounded check that expected workflows have event `pull_request` runs for the exact current PR head SHA. Use the native forge tool if it exposes event provenance, or `gh run list --commit <sha> --json workflowName,event,status` when the harness permits it. A `workflow_dispatch` run or commit check-run alone is not evidence that PR-triggered CI ran.

If runs are missing, inspect base-branch and other workflow filters. When authorized and appropriate, close and promptly reopen the PR, preserving head SHA and draft state, then verify the reopened PR and expected runs. If that fails, use an empty commit only within existing push authority and allowance; manual dispatch is never a substitute.

Report the observed checks for that SHA using the [Worker report checklist and Outcome line](worker.md#report-checklist). If runs are pending or the trigger is still unverified, report what you observed and hand back to the Manager for [native watch and follow-through](manager-sync.md#pr-check-notifications). A subsequent CI fix or recovery assignment needs the current head, run details when available, and explicit recovery authority.
