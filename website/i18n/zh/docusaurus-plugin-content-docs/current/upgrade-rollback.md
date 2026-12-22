---
title: 升级、回滚与卸载
description: 更新启动器和技能，恢复 Worker 配置，或移除安装和托管设置。
---

按本页更新 AWB 技能和托管配置，或在保留个人指令的前提下卸载 AWB。

## 更新启动器和技能 {#upgrade}

:::note[更新或回滚前]
本页的 AWB `setup`、`install`、`update`、`status`、`trust` 和 `uninstall` 命令仅适用于默认 Codex 主目录（`~/.codex`）。如果 `CODEX_HOME` 指向其他位置，请保留当前设置，暂停更新或回滚托管配置。在使用自定义主目录的 Codex 会话中，`/hooks` 只能查看已在该目录注册的钩子。
:::

如果已通过 npm 全局安装 AWB，请在终端里按顺序执行以下命令。

```sh
npm install -g @onsager/awb@latest
awb update
awb status --verbose
```

第一行更新命令行工具。`awb update` 按照 Skills 锁文件更新技能并重新应用配置。如果只需更新技能和配置，可以跳过第一行。如果已手动更新技能或只改了本地配置，直接运行 `awb install` 即可。

配置时，AWB 会自动信任自己管理的 Codex 钩子。查看状态，如果仍有钩子未受信任，请[检查信任记录](./troubleshooting.md#codex-trust)。新开会话使更改生效。

### 排查旧版启动器

如果先前通过 npx 安装，或 PATH 中排在最前面的是旧版启动器，可直接指定最新的 npm 包。

```sh
npx --yes @onsager/awb@latest setup
npx --yes @onsager/awb@latest status --verbose
```

如果使用了多个 npm 前缀，先用 `npm prefix -g` 查看当前前缀。要更新其他前缀下的启动器，请把下方路径替换为目标前缀。

```sh
npm install -g --prefix "/path/to/npm-prefix" @onsager/awb@latest
```

旧版 npm 启动器（如 v0.3.2）的 `--version` 会显示 npm 包版本，而 `status` 由已安装的技能执行。升级后，另一个前缀中的旧版仍可能排在 PATH 最前面。用 `status --verbose` 查看 `awb` 和 `agent-workbench` 各自的第一条路径。在 POSIX 系统上用 `command -v awb` 和 `command -v agent-workbench`，在 PowerShell 中用 `Get-Command awb, agent-workbench -All`，确认 shell 实际选中的路径。如果需要保留旧版包，把托管启动器目录或已更新前缀的启动器目录放在前面。如果 npm 提示与同目录的托管启动器冲突，改用上面的 npx 命令，或选一个不同的 npm 前缀。

在 Windows 上，如果正在运行旧版 `.cmd` 启动器，AWB 会暂时保留它。请从更新后的 npm 前缀运行 `awb setup` 或 `awb update`，让 AWB 清理旧版托管启动器。

## 应用固定版本的公开技能和个人技能 {#pinned-skills}

如果这次升级指定了确切的提交，先分别安装公开技能和已配置的个人技能。将 `PUBLIC_COMMIT` 和 `PERSONAL_COMMIT` 替换为完整的 40 位提交 SHA，将 `ORG/REPO` 和 `example-workbench` 替换为私有仓库和配置中的技能名。用现有的 GitHub 权限访问私有仓库。如果只用公开技能，跳过第二条命令。如果保留全局 npm 启动器，用上面的前缀命令安装对应的包版本。

```sh
npx --yes skills@1.10.1 add 'https://github.com/onsager-ai/agent-workbench#PUBLIC_COMMIT' -g -a codex -a claude-code --skill '*' -y
npx --yes skills@1.10.1 add 'https://github.com/ORG/REPO#PERSONAL_COMMIT' -g -a codex -a claude-code --skill example-workbench -y
node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" install
node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" status --verbose
```

两条 `node` 命令都可以在 PowerShell 中运行。所需技能都安装成功后，运行 `install` 应用磁盘上的文件并更新托管启动器。这一步无需刷新技能。即使旧版 npm 启动器排在 PATH 最前面，也可以直接运行这条 `status` 命令，查看已安装的运行版本、已应用的配置版本和 PATH 中的命令。常规更新使用 `setup` 或 `update`，已有托管配置时会按 Skills 锁文件记录的来源和引用刷新。首次通过 npm 安装技能时会使用公开仓库的默认引用。npm 包版本规定了 npm `setup` 所需的最低运行版本。如果刷新后仍低于该版本，`setup` 会报错，托管配置不会重新应用。

## 迁移旧版配置 {#config-migration}

使用默认 Codex 主目录时，`awb install` 和 `awb update` 会将用户设置迁移到[用户配置目录](./workers-config.md#files)，默认为 `~/.awb`。命令会在所选主目录中查找以下旧文件。

| 旧版文件 | 迁移内容 |
| --- | --- |
| `~/.config/agent-workbench/workers.yml` | Worker 设置。如果使用当前用户主目录，且 `XDG_CONFIG_HOME` 是绝对路径，则从 `$XDG_CONFIG_HOME/agent-workbench/workers.yml` 读取。 |
| `~/.config/agent-workbench/operator.json` | 将 `personalSkill` 改为 `personal_skill`。如果旧文件中还有 `thermalHosts`，先把它的值移到用户 YAML 的 `policy.one_shot_thermal_hosts`，再删除旧 JSON 中的这个字段并重试。 |
| `~/.config/agent-workbench/decide.json` | 接口和模型写入 `config.yml`。新建 `decide` 段时，密钥写入 `decide.key`。 |

首次迁移时，AWB 会补齐缺少的设置，并接受两边相同的值。值不一致时会停止迁移，报出两个文件的路径和冲突字段，配置和密钥都不会写入。先备份两份文件，再把冲突的值改成一致。如果新文件已经包含这个旧文件里需要保留的所有设置，也可以把旧文件移到别处。密钥冲突时，先确认要用哪一个密钥，再让旧文件和新配置引用的密钥一致，也可以移走旧决策文件。处理完再重跑命令。保留旧文件，降级时还会用到。

AWB 先写入新密钥，再发布 YAML。如果写完密钥后中断，重跑时只要内容一致且文件通过检查，就会复用该文件。如果 YAML 已有 `decide` 段，但引用的密钥丢了，请在报错路径恢复密钥，按[密钥配置说明](./decide-config.md#config)设置权限，再运行安装或更新命令。如果这次仍要导入旧决策配置，恢复的密钥必须和旧文件中的一致。

导入成功后，AWB 会在所选主目录的 `~/.local/state/agent-workbench/config-v3-migrated` 中记录迁移完成。以后安装或更新会跳过旧文件，即使你从 YAML 中删掉某项设置，也不会重新导入。卸载会保留 `config.yml`、密钥和迁移记录。

### 迁移团队或仓库配置 {#tracked-config}

迁移团队配置前，备份当前文件，并在同一工作目录运行 `awb workers`，记下生效的设置。

1. 把团队技能目录里的 `workers.yml` 改名为 `config.yml`，把整个 `workers.d/` 改名为 `config.d/`。保留所有本地配置片段。
2. 把各文件中已有的 `version: 2` 改为 `version: 3`。没有版本号的片段可以保持原样。v3 不支持 YAML 别名，请用别名引用的实际内容替换它。
3. 再运行一次 `awb workers`，对比生效的设置。如果新旧两套文件同时存在，AWB 会比较合并后的设置。两者不一致时，先解决冲突。确认一致后，把旧文件移出技能目录，消除旧版配置警告。
4. 由操作者在终端运行 `awb install`，刷新已记录的路径。用 `awb status --verbose` 确认 `Resolved Worker configuration` 显示 `applied`。即使设置值没变，旧路径也可能让状态显示为 `outdated`。

仓库配置请按[仓库迁移步骤](./repository-config.md#runtime)操作。

## 恢复之前的配置 {#recover}

以下 AWB 命令仅适用于默认 Codex 主目录。

改坏了 Worker 配置时，在用户 `config.yml` 中恢复之前的 Worker 设置，再运行 `awb install`。技能更新失败时，先运行 `npx --yes @onsager/awb@latest status --json`。如果主目录下的运行代码或 Skills 锁文件不完整，先从已核实的副本恢复对应文件。启动器如果改过，检查后另存改动。然后在 POSIX 系统运行 `node ~/.agents/skills/workbench-setup/scripts/workbench.mjs install`，或在 PowerShell 中运行 `node "$HOME/.agents/skills/workbench-setup/scripts/workbench.mjs" install`，再重新运行 setup。

`awb uninstall` 会回滚 AWB 托管的配置，保留个人修改和备份。备份是历史快照，查看内容后只恢复所需的设置。

## 降级到使用旧配置的版本 {#downgrade}

1. 如果已应用托管配置，请在当前启动器及其配套技能仍在时，使用默认 Codex 主目录（`~/.codex`）运行 `awb uninstall`。如果 `CODEX_HOME` 指向其他位置，请保留当前设置、技能和启动器，并停止操作。

   只有成功卸载托管配置，或只安装过技能且从未应用托管配置，才可继续。如果已应用托管配置，但跳过了卸载、命令提示未执行任何操作，或卸载失败，请停止并保留技能和启动器。保留 `config.yml`、`decide.key`（或你指定的密钥文件）和迁移记录。
2. 如果移走过旧文件，先放回原处。`workers.yml` 使用[上面列出的默认路径或绝对 XDG 路径](#config-migration)，`operator.json` 和 `decide.json` 放回所选主目录下的 `~/.config/agent-workbench`。在 POSIX 系统上，将 `decide.json` 的权限设为 `0600`。在 Windows 上，参照[密钥配置中的 Windows 步骤](./decide-config.md#config)，只给文件所有者访问权限。
3. 重新安装旧版 CLI 和配套技能。npm 版本号只固定启动器，安装技能时也要选对应的版本或提交。迁移后如果改过仍需保留的设置，把这些改动同步回旧文件。旧版本如果依赖团队或仓库的旧文件名，由相应维护者恢复。

## 卸载 AWB {#uninstall}

只有启用过可选的 Linux 温度日志服务，才需要执行此命令。已有温度日志会保留。

```sh
awb ops thermal uninstall
```

如果已应用托管配置，请在当前启动器及其配套技能仍在时，使用默认 Codex 主目录（`~/.codex`）运行 `awb uninstall`。如果 `CODEX_HOME` 指向其他位置，请保留当前设置、技能和启动器，并停止操作。

```sh
awb uninstall
```

只有成功卸载托管配置，或只安装过技能且从未应用托管配置，才可继续。如果已应用托管配置，但跳过了卸载、命令提示未执行任何操作，或卸载失败，请停止并保留技能和启动器。

接下来移除五项公开技能。

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

如果通过 npm 全局安装了启动器，再卸载 npm 包。

```sh
npm uninstall -g @onsager/awb
```

卸载会保留当前的个人指令。Windows 上如果改动过托管的 Codex 指令副本，卸载也会原样保留该文件。如果文件仍带有 AWB 标记且你打算重新安装，先把个人修改移到 `~/.agents/AGENTS.md`，再把保留的副本移到其他位置。
