English | [简体中文](README.zh-CN.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/agent-workbench-lockup-dark.svg">
    <img src="docs/brand/agent-workbench-lockup-light.svg" alt="Agent Workbench" width="360">
  </picture>
</p>

# Agent Workbench

CLI skills and policy hooks that help Claude Code and Codex delegate coding tasks and check the results.

[onsager-ai/agent-workbench on GitHub](https://github.com/onsager-ai/agent-workbench) · [`@onsager/awb` on npm](https://www.npmjs.com/package/@onsager/awb)

## How it works

The session you talk to is the **Manager**. It plans the task, gives a **Worker** a specific job, then checks the diff and any test results before reporting back. Workers are subagents built into Claude Code or Codex. Small tasks can start on a faster, cheaper model. The most capable Worker tier needs your approval each time.

A **policy hook** is a script that checks an agent’s actions, such as file edits, shell commands, and Worker launches. If a Claude Code Manager tries to edit a source file without approval, the hook blocks the edit and tells it to delegate to a Worker in one of the first two model tiers (L1 or L2). For a small bug fix, the Manager can ask a Haiku Worker to make the change on a task branch, then review the result.

[Read how we run 12 AI managers with this setup.](https://www.marvinzhang.dev/blog/from-five-ai-managers-to-twelve)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/how-it-works-dark.svg">
    <img src="docs/media/how-it-works-light.svg" alt="The Manager delegates to Workers, checks their results, and can hand work over to another Manager. The policy hook checks actions along the way." width="720">
  </picture>
</p>

Watch a Claude Code Manager delegate an off-by-one fix to a Haiku Worker, then verify the diff, commit, and tests.

<img src="docs/media/session.gif" alt="A Claude Code Manager gives a Haiku Worker a bug to fix on a task branch, then checks the Worker’s changes." width="720">

## Get started in five minutes

You’ll need Linux or macOS, Node.js 22.20 or newer, Git, and Claude Code or Codex CLI already installed and signed in. For Codex hooks, use Codex CLI 0.141 or newer.

1. Install the skills and apply the shared setup.

   ```sh
   npx @onsager/awb setup
   ```

   Setup installs the launcher at `~/.local/bin/agent-workbench`. If `~/.local/bin` is on your PATH, you can run `agent-workbench` directly.

2. If you use Codex, review and accept the hook trust prompt.

   ```sh
   ~/.local/bin/agent-workbench trust
   ```

   If you use a custom Codex home, review and trust the hooks with `/hooks` in that Codex session.

3. Check the setup.

   ```sh
   ~/.local/bin/agent-workbench status
   ```

   Look for `setup: applied` and the hook status for your coding tool. For Codex, confirm the hooks show as `trusted`.

4. Open a new Claude Code or Codex session in a Git repository with a small fix you can review. Try this prompt.

   > Delegate a small fix to a Worker. Have it fix a typo in this repository’s README on a new task branch. Review the diff and tell me what changed.

   In Codex, enable the built-in subagent tools if needed. To apply the same per-turn Manager limits as Claude Code, follow the [Codex Manager setup](docs/reference.md#enrol-a-native-codex-manager).

   From the repository, see the local worktrees and their branches. If the GitHub CLI (`gh`) is installed and signed in, the command also shows your open pull requests.

   ```sh
   ~/.local/bin/agent-workbench lanes
   ```

For handoffs and comparisons with other tools, see the [overview](docs/overview.md). For manual and project-local installs, updates, and branch cleanup, see the [reference](docs/reference.md). It also explains how to set up [Worker profiles for switching providers](docs/reference.md#neutral-profile-for-provider-switching).

## What setup changes

Setup writes to your home directory. It installs the skills and launcher, adds shared instructions while preserving your own text, and registers the policy hook. It configures a default 300,000-token target for automatically summarizing long conversations and adds Haiku, Sonnet, and Opus Worker definitions for Claude Code. See the [list of files and settings](docs/reference.md#apply-shared-global-instructions).

## What the policy hook enforces

- Blocks agent commands that check out, commit to, or push a local `main` or `master` branch.
- Requires approval before dispatching an L3 Worker, which is Opus in the default profile.
- Blocks GitHub polling, `while` or `until` loops with `sleep`, and `for` loops with both `sleep` and `gh`.
- Limits an unapproved Claude Code or enrolled Codex Manager to five counted work calls per turn. The Manager can make a one-off CI log read within that limit and delegate longer investigations.
- Sends a final reply back when it ends in a question the agent should ask through the coding tool’s question interface.

See the [hook rules and Codex differences](docs/reference.md#profiles-and-worker-ladder).

## Skills

The skills are published on [skills.sh](https://skills.sh/onsager-ai/agent-workbench). A skills-only install copies the skill files and leaves hooks and global instructions for you to apply. Run `npx @onsager/awb setup` to install the skills and apply both, or run `~/.local/bin/agent-workbench install` if you already have the launcher and skill files.

- **manage-lane** keeps track of the task, what you approved, and handovers.
- **orchestrate-harnesses** coordinates Workers and Managers.
- **prompt-for-decisions** presents choices with a recommendation.
- **host-ops** manages CPU-heavy work and disk space.
- **workbench-setup** applies shared instructions while preserving your own text.
- **review-storybook** is optional and covers reviewing Storybook previews on mobile.

## Thermal helper (Linux)

On a Linux machine with a supported temperature sensor, run `~/.local/bin/agent-workbench ops thermal now` to check the temperature before heavy local work. Run the work with `~/.local/bin/agent-workbench ops thermal gate -- <command>`. To enable background logging with user systemd, run `~/.local/bin/agent-workbench ops thermal install` after setup. See [thermal operations](docs/reference.md#thermal-operations).

## Undo

If you enabled the optional thermal logger, run `~/.local/bin/agent-workbench ops thermal uninstall` first. Your thermal logs are retained.

```sh
~/.local/bin/agent-workbench uninstall
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup review-storybook
```

The first command rolls back managed setup and preserves your own edits. The second removes the Agent Workbench skills. To remove every global skill, use `npx skills remove -g --all`.

## License

MIT. See [LICENSE](LICENSE).
