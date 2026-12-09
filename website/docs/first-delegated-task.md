---
title: First delegated task
description: Delegate a small repository change and review the Worker’s diff and checks.
---

import {AgentPrompt, EndpointBar, Step, Steps} from '@site/src/components/DocsBlocks';

Start with a small change whose diff you can inspect at a glance. Open a new Claude Code or Codex session in a repository you can edit, with its native subagent tools available.

<EndpointBar />

## First-task prompt {#prompt}

<AgentPrompt title="Agent prompt" copyLabel="Copy prompt">

Delegate a small fix to a Worker. Have it fix a typo in this repository’s README on a new task branch. Review the diff and tell me what changed.

</AgentPrompt>

## Manager and Worker workflow {#workflow}

<Steps>
<Step number={1} title="Give the Worker a bounded brief">

The Manager specifies the repository and branch, the target file, the allowed changes, the checks to run, and the evidence to return.

</Step>
<Step number={2} title="Make and verify the change">

The Worker follows the brief, checks the change, and reports the diff, checks, and any limitations. Workers do their assigned work directly and do not launch nested agents.

</Step>
<Step number={3} title="Review the handback">

The Manager checks the branch and diff, confirms the edit stays within scope, and reports what changed and how it was verified.

</Step>
</Steps>

## Choose a Worker tier {#tiers}

| Level | Use it for |
| --- | --- |
| L1 | Bounded changes with clear acceptance criteria, such as a README typo. |
| L2 | Research, technical spikes, and architecture work. |
| L3 | The strongest tier, with explicit user approval for each task. |

## Check the result {#review}

- Confirm the Worker used the intended repository and task branch.
- Review the diff for the requested edit and any unrelated changes.
- Check which verification ran, its result, and any limits on what it proved.
