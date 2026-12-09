---
title: Overview
description: See how Agent Workbench gives coding agents shared instructions, skills, and policy hooks.
---

import {EndpointBar} from '@site/src/components/DocsBlocks';

Agent Workbench (AWB) gives Claude Code and Codex the same working instructions, reusable skills, and policy hooks. Its setup applies to your user account, so you can use the same workflow across repositories.

<EndpointBar />

## What you get {#what-you-get}

- **Shared instructions** describe how the user-facing session plans work, delegates, and verifies results.
- **Portable skills** supply procedures for delegation, user decisions, lane continuity, host operations, and setup.
- **Policy hooks** enforce selected rules where your agent supports them. On Codex, review and trust the hooks before they can run.
- **The `awb` CLI** applies, verifies, updates, and removes managed setup in your home directory.

## How delegation works {#delegation}

The agent you talk to is the **Manager**. It keeps your goal and acceptance criteria in view, hands bounded work to a **Worker**, and checks the result against your request. A Worker receives a specific task and reports its changes and evidence back to the Manager.

[Install and verify](./install.md), then try your [first delegated task](./first-delegated-task.md).

## Where changes go {#scope}

Setup writes managed files and configuration in your home directory. It preserves existing personal instructions and hooks. It leaves project files in place. See [CLI reference and rollback](./cli-reference.md) for how to undo the managed setup.
