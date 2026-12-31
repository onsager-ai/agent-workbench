---
title: 升级、回滚与卸载
description: 刷新托管配置，在 Linux 上按固定版本升级，或恢复和卸载。
---

你可以刷新当前版本，在 Linux 上用经校验的平台包升级，或卸载 AWB 并保留个人指令。

## 在已登记的 Linux 主机上申请稳定版升级 {#request-upgrade}

运行 `awb request-upgrade`，即可申请在下一个维护窗口升级到官方最新稳定版。命令不接受参数。重复提交只保留一条申请，排队期间当前安装保持不变。

管理员需先[登记主机](https://github.com/onsager-ai/agent-workbench/tree/main/docs/examples/enrolled-upgrades)。独立账号会核对 GitHub 发布包和 npm 包，确认其中的 Linux 可执行文件完全相同。待相关会话全部结束后，维护服务会核验主机授权并使用现有升级日志执行升级。只有登记时指定且身份完全匹配的旧钩子才能迁移信任记录。遇到其他信任冲突，升级会停止。维护结束后可运行 `awb status --verbose` 查看结果。

## 更新启动器和技能 {#upgrade}

:::note[更新或回滚前]
本页的 AWB `setup`、`install`、`update`、`status`、`trust` 和 `uninstall` 命令仅适用于默认 Codex 主目录（`~/.codex`）。如果 `CODEX_HOME` 指向其他位置，请保留当前设置，暂停更新或回滚托管配置。在使用自定义主目录的 Codex 会话中，`/hooks` 只能查看已在该目录注册的钩子。
:::

首次安装请参阅[安装指南](./install.md#install)。npm 包通过小型 JavaScript 启动器选择随包提供的 Rust 可执行文件，其中内置了对应版本的公开技能。npm 包提供 `awb` 和 `agent-workbench` 两个命令。

在已配置的主机上，`awb update` 重新应用当前版本内置的公开技能、指令、钩子和设置，并自动信任 AWB 管理的 Codex 钩子。请保留现有的 npm 包。需要跨版本升级时，按下文核实安装是否符合升级条件。

```sh
awb update
awb status --verbose
awb status --json
```

确认输出为 `Setup: applied`（JSON 中 `setup_state` 为 `"applied"`），且 AWB 管理的 Codex 钩子均显示 `trusted`。如果还有未受信任的钩子，请[检查信任记录](./troubleshooting.md#codex-trust)。新开会话使配置生效。

添加 `policy.rule_mode` 或 `policy.agent_policy` 前，请按[规则模式的启用和回退步骤](./workers-config.md#typed-rule-rollout)核对安装版本和规则目录。支持这些设置的版本默认使用预览模式，直到受信任的用户或团队明确启用强制执行。

### 排查旧版启动器

在 POSIX 系统上，检查当前终端使用的路径。

```sh
command -v awb
command -v agent-workbench
npm prefix -g
```

Windows 上请使用 PowerShell。

```powershell
Get-Command awb, agent-workbench -All
npm prefix -g
```

请使用已核实的安装版本检查状态和修改配置。在 `awb status --verbose` 中查看已注册的可执行文件和两个命令的路径。

## 应用固定版本的公开技能和个人技能 {#pinned-skills}

请使用与公开源码完整提交 SHA 对应的平台包。如果已配置个人技能，请保留已安装的固定提交。AWB 会在 [Linux 升级](#operator-upgrade)时校验这些信息。

## 在 Linux 上审核、升级和恢复现有安装 {#operator-upgrade}

请使用经独立校验的 Linux 平台包，例如对应 `@onsager/awb-linux-x64` 的发布附件 `awb-linux-x64.tgz`。`awb upgrade` 只支持 Linux，macOS 和 Windows 需要安排手动迁移。确定迁移方案之前，请保留当前配置和安装。

先关闭 Agent 会话并暂停其他安装或配置操作，再用已安装 AWB 的账号打开独立的交互式操作者终端。当前 npm 前缀和托管文件须归该用户所有，位于所选主目录内，并与升级日志在同一文件系统。npm 前缀应与 `~/.local` 分开，PATH 中应移除第三方启动器。

Linux 预检会检查所选主目录下通往托管路径的现有目录（包括现有的 npm 前缀）：它们须是真实目录（不能是符号链接），归已安装 AWB 的账号所有，且不带组写或其他用户写权限。例如，`0755` 或 `0700` 满足这项父目录权限检查，而 `0775` 即使在 `0700` 主目录下也会失败。升级日志目录（`~/.local/state/agent-workbench/upgrade`）及其事务工作目录须严格为 `0700`。预检因路径中止时，请先核查该具体目录，不要递归修改权限。

将 `TARGET_ARCHIVE` 设为归档的绝对路径，`TARGET_SHA256` 设为从独立渠道获取的校验值，`ACTIVE_PREFIX` 设为 npm 前缀的绝对路径，`PUBLIC_COMMIT` 设为目标公开源码的完整提交 SHA。确认升级结果前请保留临时引导前缀。

```sh
bootstrap=$(mktemp -d)
printf '%s  %s\n' "$TARGET_SHA256" "$TARGET_ARCHIVE" | sha256sum --check
```

校验通过后再继续。如果当前软件包与目标不同，请在下面的升级命令中用 `--previous-package` 传入与当前安装完全匹配的原始归档。通用 npm 包 `@onsager/awb` 也需要提供原始归档，包括 v0.3.5 等旧版本。目标归档缺少匹配公开提交的内置源码信息时，请提供 `--manifest PATH`。如果已安装公开技能的锁文件缺少固定提交，请通过 `--previous-public COMMIT` 提供已核实的安装版本。若已配置个人技能，请用 `--personal COMMIT` 指定已安装的固定提交。显式传入的 `--previous-personal COMMIT` 须与该提交一致。需要指定其他主目录时可加 `--home HOME`。

```sh
npm install -g --prefix "$bootstrap" --ignore-scripts "$TARGET_ARCHIVE"
"$bootstrap/bin/awb" upgrade --npm-prefix "$ACTIVE_PREFIX" \
  --package "$TARGET_ARCHIVE" --sha256 "$TARGET_SHA256" --public "$PUBLIC_COMMIT"
```

核对升级计划和 Codex 审批提示，再输入屏幕上显示的 `apply` 命令。即使钩子的可执行文件路径没变，也要核对 Codex 钩子注册的信任键或哈希是否发生变化。安装内容发生变化时，计划会失效。重复执行已完成的计划时会提示无需操作。新开会话前，请用 `awb status --verbose` 或 `awb status --json` 确认配置已应用，且托管 Codex 钩子均受信任。

如果操作中断，请从操作者终端使用已校验的临时启动器恢复。下次升级也会先尝试恢复。如果恢复报告文件被修改，请先备份改动，对照记录处理冲突，再重跑恢复命令。

```sh
"$bootstrap/bin/awb" upgrade --recover
```

要撤销已完成的原生升级，请审核并应用回滚计划。如果升级时指定了其他主目录，恢复或回滚时也要加上 `--home HOME`。

```sh
awb upgrade --rollback
```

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
4. 由操作者在终端运行 `awb install`，刷新已记录的路径。用 `awb status --verbose` 确认输出为 `Setup: applied`。

仓库配置请按[仓库迁移步骤](./repository-config.md#runtime)操作。

## 恢复之前的配置 {#recover}

以下 AWB 命令仅适用于默认 Codex 主目录。

改坏了 Worker 配置时，在用户 `config.yml` 中恢复之前的设置，再运行 `awb install`。如果操作中断，请先用当前已核实版本的 `awb status --json` 检查状态。如果报告安装回滚待处理，请运行以下命令。如果中断的是升级，请按 [Linux 升级恢复步骤](#operator-upgrade)操作。

```sh
awb install --recover
```

`awb uninstall` 会回滚 AWB 托管的配置，保留个人修改和备份。备份是历史快照，查看内容后只恢复所需的设置。

## 降级到使用旧配置的版本 {#downgrade}

1. 如果已应用托管配置，请在当前启动器及其配套技能仍在时，使用默认 Codex 主目录（`~/.codex`）运行 `awb uninstall`。如果 `CODEX_HOME` 指向其他位置，请保留当前设置、技能和启动器，并停止操作。

   只有成功卸载托管配置，或只安装过技能且从未应用托管配置，才可继续。如果已应用托管配置，但跳过了卸载、命令提示未执行任何操作，或卸载失败，请停止并保留技能和启动器。保留 `config.yml`、`decide.key`（或你指定的密钥文件）和迁移记录。
2. 如果移走过旧文件，先放回原处。`workers.yml` 使用[上面列出的默认路径或绝对 XDG 路径](#config-migration)，`operator.json` 和 `decide.json` 放回所选主目录下的 `~/.config/agent-workbench`。在 POSIX 系统上，将 `decide.json` 的权限设为 `0600`。在 Windows 上，参照[密钥配置中的 Windows 步骤](./decide-config.md#config)，只给文件所有者访问权限。
3. 重新安装旧版 CLI 和配套技能。如果旧版把技能和命令行工具分发为不同的软件包，请选择配套版本。迁移后如果改过仍需保留的设置，把这些改动同步回旧文件。旧版本如果依赖团队或仓库的旧文件名，由相应维护者恢复。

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

托管卸载会移除 AWB 管理且未被修改的文件。如果还要移除用 Skills CLI 单独安装的公开技能，请只移除你安装过的 AWB 技能。以下命令适用于五项都装过的情况。

```sh
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
```

如果全局安装了 `@onsager/awb`，请运行下面的命令。如果升级时换成了 Linux 平台包，请指定实际安装的平台包名和安装时的 npm 前缀。

```sh
npm uninstall -g @onsager/awb
```

卸载会保留当前的个人指令。Windows 上如果改动过托管的 Codex 指令副本，卸载也会原样保留该文件。如果文件仍带有 AWB 标记且你打算重新安装，先把个人修改移到 `~/.agents/AGENTS.md`，再把保留的副本移到其他位置。
