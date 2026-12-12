---
title: 为 awb decide 配置模型
description: 指定用于选项评分的 System One 接口、模型和凭证。
---

为 `awb decide` 指定服务商的 System One 接口和完整模型 ID，即可让模型对备选项打分。

## 配置接口和密钥 {#config}

在[用户配置文件](./workers-config.md#files)中加入以下内容。默认路径为 `~/.awb/config.yml`。

如果配置了 `decide`，就必须同时填写 `endpoint` 和 `model`。

```yaml
version: 3
decide:
  endpoint: https://example-gateway.example/v1/systemone
  model: example-decision-model
  api_key_file: decide.key
```

- `endpoint` 是发送 System One POST 请求的完整 HTTP(S) 地址。远程服务请用 HTTPS。地址里不能带认证信息、查询参数或片段。
- `model` 填该接口实际提供的完整模型 ID。
- `api_key_file` 默认为与 `config.yml` 同目录的 `decide.key`。相对路径以配置目录为准，也可以填写绝对路径。

如果你还在用旧版 `decide.json`，`awb decide` 会继续读取这个文件，直到你用 `awb install` 或 `awb update` 完成迁移，之后就会改读 `~/.awb/config.yml`。

把 Bearer 密钥单独写在密钥文件里，只写一行，内容不能为空。文件末尾可以有一个 LF 或 CRLF 换行。密钥不要写进 YAML，也不要提交到 Git。

### macOS 和 Linux

密钥必须是当前用户拥有的普通文件，权限必须为 `0600`。下面以默认路径为例，先创建文件，再用编辑器填入密钥。

```sh
mkdir -p ~/.awb
(umask 077; touch ~/.awb/decide.key)
chmod 600 ~/.awb/decide.key
```

### Windows

AWB 只检查密钥是不是普通文件。要让文件仅对所有者开放，请用自己的账号新建空文件，给该账号读写权限，再移除继承的权限。下面是在 PowerShell 中操作默认路径的示例。

```powershell
$awbKeyDir = Join-Path $env:USERPROFILE '.awb'
New-Item -ItemType Directory -Path $awbKeyDir -Force | Out-Null
$awbKey = Join-Path $awbKeyDir 'decide.key'
New-Item -ItemType File -Path $awbKey
$awbOwner = whoami
icacls $awbKey /grant:r "${awbOwner}:(R,W)"
icacls $awbKey /inheritance:r
icacls $awbKey
```

确认输出中只有自己的账号有访问权限，再用编辑器填入密钥。对于已有的文件，可用 `icacls $awbKey /remove:g "<账号>"` 删除授予其他账号的显式权限，然后再检查一遍。

## 请求一条决策建议 {#example}

```sh
awb decide <<'JSON'
{
  "state": "文档拉取请求已通过检查，正在等待评审。",
  "question": "接下来怎么做？",
  "options": ["等待评审", "发起评审请求"]
}
JSON
```

输入可以是一个 JSON 对象，也可以是非空数组。每个对象都需要字符串类型的 `state` 和 `question`。可给出 1 至 255 个互不重复的非空白选项，也可省略 `options`，使用默认的 `prune`、`ignore`、`reply` 和 `prioritize`。AWB 按输入顺序返回一个 JSON 数组，每项包括所选结果 `chosen`、各选项的概率和分数说明 `options`、服务商返回的 `model`，以及 token 用量 `usage`。

状态、问题和选项会发送给服务商，请在调用前删去其中的隐私信息。模型给出的是建议，采取行动前仍需按自己的规则判断。

## System One 接口约定 {#system-one}

服务商需要实现 TypeSafe System One 的选择题接口。AWB 为每个输入条目单独发送一次带 Bearer 认证的 POST。请求包含 `model`、`state` 和 `questions.decision`，其中选择题的每个候选项都有一个随机 ID。

响应需要包含字符串 `model`、整数 `usage.input_tokens` 和 `usage.output_tokens`，以及 `answers.decision`。答案中的 `type` 必须为 `"choice"`，`choice` 是所选 ID，`confidence` 在 0 到 1 之间，`probabilities` 必须包含每个候选项 ID 对应的概率。各概率须在 0 到 1 之间，总和与 1 的误差不能超过 0.05，所选项的分数必须最高。AWB 会把 ID 映射回原始选项文字。[System One API](https://docs.typesafe.ai/api/system-one)

每次请求的超时时间为 30 秒。任意请求失败或响应无效时，命令以状态码 `1` 退出，将诊断信息写到标准错误，不输出结果数组。
