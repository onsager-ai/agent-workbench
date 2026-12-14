English | [简体中文](README.zh-CN.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/agent-workbench-lockup-dark.svg">
    <img src="docs/brand/agent-workbench-lockup-light.svg" alt="Agent Workbench" width="360">
  </picture>
</p>

# Agent Workbench

Think of AI coding tools like Claude Code or Codex as factories. They run the AI workers that write your code. Agent Workbench gives your main chat a foreman’s playbook and work rules for splitting up a job, assigning it to workers, and checking their results.

AWB’s managed `setup`, `install`, `status`, `trust`, `update`, and `uninstall` commands require the default Codex home (`~/.codex`). If `CODEX_HOME` points elsewhere, stop before running these commands and keep your current setting. In a Codex session using the custom home, `/hooks` can only show hooks already registered there.

```sh
npx @onsager/awb setup
```

CLI skills and policy hooks for Claude Code and Codex.

[onsager-ai/agent-workbench on GitHub](https://github.com/onsager-ai/agent-workbench) · [`@onsager/awb` on npm](https://www.npmjs.com/package/@onsager/awb)

## How it works

The session you talk to is the **Manager**. It plans the task, gives a **Worker** a specific job, then checks the diff and any test results before reporting back. Workers are subagents built into Claude Code or Codex. Small tasks can start on a faster, cheaper model. The most capable Worker tier needs your approval each time.

A **policy hook** checks actions such as file edits, shell commands, and Worker launches. It can block a protected action such as an unauthorized push to `main`. Routine work uses the client's native permissions. The hook records warnings and deviations from defaults alongside protected denials.

[Read how we run 12 AI managers with this setup.](https://www.marvinzhang.dev/blog/from-five-ai-managers-to-twelve)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/how-it-works-dark.svg">
    <img src="docs/media/how-it-works-light.svg" alt="The Manager delegates to Workers, checks their results, and can hand work over to another Manager. The policy hook checks actions along the way." width="720">
  </picture>
</p>

Watch a Claude Code Manager delegate an off-by-one fix to a Haiku Worker, then verify the diff, commit, and tests.

<img src="docs/media/session.gif" alt="A Claude Code Manager gives a Haiku Worker a bug to fix on a task branch, then checks the Worker’s changes." width="720">

## Platform support

| Platform | Install / CLI / Hooks | Notes & limits |
| --- | --- | --- |
| Linux | Full support (CI-tested) | Thermal control and one-shot jobs require the Linux facilities described in the reference. `awb prune` previews eligible local branches and worktrees. Worktree eligibility checks require `/proc`. |
| macOS | Supported (CI-tested) | `awb ops thermal` and `awb ops run-once` require Linux. Without Linux `/proc`, `awb prune` previews eligible branches without worktrees and skips worktrees. Codex uses Seatbelt for sandboxing. |
| Windows | Supported (CI-tested) | Codex instructions use a managed copy. PowerShell commands outside the read allowlist require Manager approval and are blocked for read-only Workers. `awb ops thermal` and `awb ops run-once` require Linux. Without `/proc`, `awb prune` previews eligible branches without worktrees and skips worktrees. Codex uses its native Windows sandbox. Use WSL or Linux for Linux kernel guarantees. |

See [platform-specific limits and fallbacks](docs/reference.md#platform-specific-limits).

Before cleanup, [review each target, including ignored files in worktrees](skills/host-ops/references/disk.md#choose-what-to-reclaim). Use Git to remove only individually verified, authorized targets. Bulk `--apply` recalculates eligibility and can remove items absent from the preview.

## Get started in five minutes

You’ll need Linux, macOS, or Windows, Node.js 22.20 or newer, Git, and Claude Code or Codex CLI already installed and signed in. For Codex hooks, use Codex CLI 0.141 or newer. On Windows, Codex hooks use the built-in Windows PowerShell, and Claude Code needs support for exec-form hooks.

Use the default Codex home (`~/.codex`) for the steps below. If `CODEX_HOME` points elsewhere, stop here and keep that setting.

1. Install the skills and apply the shared setup.

   ```sh
   npx @onsager/awb setup
   ```

   For a global npm install, run `npm install -g @onsager/awb`, then run `npm prefix -g` to find npm’s global prefix. Before running setup, verify which launcher your shell would run.

   - On Linux or macOS, `command -v awb` should return `<prefix>/bin/awb`. Check `command -v agent-workbench` against `<prefix>/bin/agent-workbench` if `awb` is missing or points elsewhere.
   - On Windows PowerShell, `(Get-Command awb).Path` should point to npm’s `awb` launcher (such as `awb.ps1` or `awb.cmd`) directly in `<prefix>`. If it’s missing or points elsewhere, check `(Get-Command agent-workbench).Path` for npm’s `agent-workbench` launcher in the same directory.

   Run `awb setup` only if `awb` resolves to the expected launcher. If only `agent-workbench` matches, run `agent-workbench setup` and use `agent-workbench` for every later AWB command. If neither matches, skip both global commands and use `npx @onsager/awb setup` above.

   After either npx or global setup, follow any PATH hint and open a new shell before continuing. If setup warns that another tool uses `awb`, use `agent-workbench` in every later AWB command, including `agent-workbench trust` and `agent-workbench status --verbose`.

2. If you use Codex, explicitly trust the hooks that AWB installed.

   ```sh
   awb trust
   ```

   Running `awb trust` explicitly approves the AWB-managed hooks in `~/.codex` without an interactive prompt. If it prints `No AWB Codex hooks are installed`, make sure Codex has initialized `~/.codex`, rerun setup, then run `awb trust` again.

3. Check the setup.

   ```sh
   awb status --verbose
   ```

   Look for `ok  Setup: v<version> is current`. In Claude Code, look for `ok  Claude hook UserPromptSubmit: applied` and the other `Claude hook` rows marked `applied`. When all registered AWB Codex hooks are trusted, verbose status shows `ok  Codex hook trust: N/N trusted`, where `N` is the hook count. With valid configuration and zero AWB Codex hook registrations, status omits the trust row. Configuration errors can still show `action needed`. Plain `awb status` counts the `ok` rows and shows details for the remaining rows.

4. Open a new Claude Code or Codex session in a Git repository with a small fix you can review. Try this prompt.

   > Delegate a small fix to a Worker. Have it fix a typo in this repository’s README on a new task branch. Review the diff and tell me what changed.

   In Codex, enable the built-in subagent tools if needed. For Manager work-count advisories, follow the [Codex Manager setup](docs/reference.md#enrol-a-native-codex-manager).

   From the repository, see the local worktrees and their branches. If the GitHub CLI (`gh`) is installed and signed in, the command also shows your open pull requests.

   ```sh
   awb lanes
   ```

For provider-specific setup with Claude Pro/Max, ChatGPT Plus/Pro, or DeepSeek API, see the [Worker provider setup guide](docs/worker-provider-setup.md). T3 is optional for local Claude Code and Codex. It adds cross-provider Worker delegation. For handoffs and comparisons with other tools, see the [overview](docs/overview.md). For manual and project-local installs, updates, and branch cleanup, see the [reference](docs/reference.md). It also explains how to set up [Worker profiles for switching providers](docs/reference.md#neutral-profile-for-provider-switching).

## What setup changes

Setup writes to your home directory. It installs the skills and launcher, adds shared instructions while preserving your own text, and registers the policy hook. It configures a default 300,000-token compaction target for Claude Code and for Codex when its config directory exists. The first upgrade from v0.2.65 with managed Codex hooks preserves the existing Codex config. Setup adds Haiku, Sonnet, and Opus Worker definitions for Claude Code. Setup never writes Codex hook trust. See the [list of files and settings](docs/reference.md#apply-shared-global-instructions).

## What the policy hook checks

- Blocks recognized pushes to protected branches, force pushes, and destructive Git resets. Working on a task branch is the default.
- Requires approval before dispatching an L3 Worker, which is Opus in the default profile.
- Can warn about GitHub polling and Manager work counts. Routine edits and shell commands follow the client's native permissions.

See the [hook rules and client coverage](website/docs/policy-hooks.md).

An opt-in preview for the local GitHub Copilot CLI checks protected-branch shell commands. It is off by default and has not been tested with a live Copilot CLI; see the [preview guide](docs/reference.md#local-github-copilot-cli-preview) for its limits and manual setup.

## Skills

The skills are published on [skills.sh](https://skills.sh/onsager-ai/agent-workbench). A skills-only install copies the skill files and leaves hooks and global instructions for you to apply. Run `npx @onsager/awb setup` to install the skills and apply both, or run `awb install` if you already have the launcher and skill files.

- **manage-lane** keeps track of the task, what you approved, and handovers.
- **orchestrate-harnesses** coordinates Workers and Managers.
- **prompt-for-decisions** presents choices with a recommendation.
- **host-ops** manages CPU-heavy work and disk space.
- **workbench-setup** applies shared instructions while preserving your own text.

## Thermal helper (Linux)

On a Linux machine with a supported temperature sensor, run `awb ops thermal now` to check the temperature before heavy local work. Run the work with `awb ops thermal gate -- <command>`. To enable background logging with user systemd, run `awb ops thermal install` after setup. See [thermal operations](docs/reference.md#thermal-operations).

## Undo

If you applied managed setup and `CODEX_HOME` points outside `~/.codex`, stop here and keep your setting, skills, and launcher.

If you enabled the optional thermal logger, run `awb ops thermal uninstall` first. Your thermal logs are retained.

With the default Codex home, roll back managed setup while the launcher and matching skills are still installed. This preserves your own edits.

```sh
awb uninstall
```

After managed uninstall succeeds, or if you only installed skills, remove the AWB skills.

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

To remove every global skill, use `npx skills remove -g --all`.

If you installed the npm CLI globally, remove it with `npm uninstall -g @onsager/awb`.

## License

MIT. See [LICENSE](LICENSE).
