---
title: 升级、回滚与卸载
description: 更新启动器和技能，恢复 Worker 配置，或移除安装和托管设置。
---

按本页更新 AWB 技能和托管配置，或在保留个人指令的前提下卸载 AWB。

## 更新启动器和技能 {#upgrade}

如果启动器是通过 npm 全局安装的，先更新 npm 包。再运行 `awb update`，由 Skills CLI 更新 AWB 已安装的技能并重新应用配置。

```sh
npm install -g @onsager/awb@0.3.2
awb update
awb --version
awb status
```

如果当初使用 npx 安装，也可以再次运行 `npx @onsager/awb@0.3.2 setup`，拉取公开技能并应用配置。npm 版本号固定的是启动器版本。Setup 从仓库的默认引用拉取公开技能，`awb update` 则沿用 Skills 锁文件中记录的来源和引用。

如果已经自行更新了技能，或刚修改本机的 Worker 配置，运行 `awb install` 应用磁盘上的文件。之后新开编码会话，必要时[检查 Codex 钩子的信任状态](./troubleshooting.md#codex-trust)。

## 恢复之前的配置 {#recover}

改坏了 Worker 配置时，恢复上一份本机 `workers.yml`，再运行 `awb install`。技能更新失败时，先读报错并运行 `awb status --json`，根据[输出中的状态和路径](./troubleshooting.md#status)找到缺失文件、无效设置或冲突，再重试。

`awb uninstall` 会回滚 AWB 托管的配置，保留个人修改和备份。备份是历史快照，查看内容后只恢复所需的设置。安装旧版 npm 包只会切换启动器版本，技能版本和托管配置需要分别更新和应用。

## 卸载 AWB {#uninstall}

只有启用过 Linux 温度日志服务，才需要执行第一条命令，已有温度日志会保留。随后在技能仍然可用时移除托管配置，最后删除五项公开技能。如果通过 npm 全局安装了启动器，再卸载 npm 包。

```sh
awb ops thermal uninstall
awb uninstall
npx skills remove -g manage-lane orchestrate-harnesses prompt-for-decisions host-ops workbench-setup
npm uninstall -g @onsager/awb
```

卸载会保留当前的个人指令。Windows 上如果改动过托管的 Codex 指令副本，卸载也会原样保留该文件。如果文件仍带有 AWB 标记且你打算重新安装，先把个人修改移到 `~/.agents/AGENTS.md`，再把保留的副本移到其他位置。
