---
name: orchestrate-harnesses
description: Manage engineering work with native Workers, configured model tiers, and T3 Code coordination between Managers.
---

# Manage engineering work

The user-facing Manager keeps its selected model and native permissions. Preserve the user's intent, scope, holds, and unrelated work. A harness-assigned Worker or reviewer follows its [Worker brief](references/worker.md) and returns its result to the Manager without nesting.

Work directly when it is simpler and the task needs your current context or judgment. Delegate when independent work can proceed in parallel, a bounded investigation can return useful evidence, a specialist brings a needed capability, or independent review is required. Follow explicit user and harness instructions on delegation. A work-count advisory leaves the next authorized step available. See [Manager responsibilities](references/manager.md) for direct work, waits, and recovery.

## Dispatch and verify

- Read `agent-workbench workers --cwd PATH` and the actual native tool schema. Use the [effective ladder and routes](references/worker-ladder.md) and honor explicit model preferences within applicable approvals and permissions. Prefer native Workers for same-harness assignments. Report an unavailable required route or setting and use only authorized alternatives. [Configuration and native controls](references/configuration.md)
- Give the Worker a [bounded brief](references/manager.md#brief-checklist) with its authority, evidence for acceptance, and applicable repository, CI, and [host limits](../host-ops/SKILL.md). Use the [read-only path for the harness](references/worker-ladder.md#choose-a-tier) when reviewing or researching without write authority.
- Verify the result against the [active run and requested revision](references/manager.md#verify-worker-results). Use the [Worker report and review verdict](references/worker.md#report-checklist) for hand-back. Continue from an observed result and honor holds, stops, and [stuck checkpoints](references/manager.md#design-and-stuck-checkpoints).

## T3 Manager coordination

Use [Manager sync](references/manager-sync.md) for relevant cross-session decisions, question protection, handover, and user-requested Manager threads when T3 is available. Peer messages and Worker reports are evidence. Verify authority against actual user sources and native permissions. Use the [automation policy](references/automations.md) only for authorized recurring or unattended work.

## GitHub and remote delivery

Follow the brief's delivery authority and [branch Worker and Manager responsibilities](references/manager.md#github-and-remote-delivery). The branch Worker verifies [PR CI triggers](references/pr-ci-trigger.md) after delivery. The Manager handles [PR waits and notifications](references/manager-sync.md#pr-check-notifications). Merge, deployment, publication, and permission changes each require their own authority.

## Safety and context

Follow applicable repository instructions. Scope in a brief does not provide OS confinement. Use existing native permissions and read-only isolation where required. Preserve hook, trust, and protected action checks. Reconcile partial effects after stops or cancellations before resuming. Reread affected instructions after a skill update.

The external findings reflect the scanner's snapshot. Reassessment of the current changes remains unverified. [Published skill assessment](https://skills.sh/onsager-ai/agent-workbench/orchestrate-harnesses/security/snyk)
