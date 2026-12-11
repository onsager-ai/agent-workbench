---
title: 为 awb decide 配置模型
description: 指定用于选项评分的 System One 接口、模型和凭证。
---

为 `awb decide` 指定服务商的 System One 接口和完整模型 ID，即可让模型对备选项打分。`workers.yml` 中的 [Worker 配置](./workers-config.md) 不影响这个命令。

## 创建配置文件 {#config}

将配置保存为 `~/.config/agent-workbench/decide.json`。使用 `awb --home PATH decide` 时，从指定主目录下的同一相对路径读取。这个命令不读取 `XDG_CONFIG_HOME`。

在 macOS 或 Linux 上，首次配置时可用以下命令创建目录和私有文件。

```sh
mkdir -p ~/.config/agent-workbench
chmod 700 ~/.config/agent-workbench
(umask 077; touch ~/.config/agent-workbench/decide.json)
chmod 600 ~/.config/agent-workbench/decide.json
```

编辑文件，把下面的三个值全部换成服务商提供的配置。在 Windows 上，请将文件放在访问权限受限的用户目录中。

```json
{
  "endpoint": "https://example-gateway.example/v1/systemone",
  "model": "example-decision-model",
  "api_key": "replace-with-your-private-key"
}
```

- `endpoint` 填写 System One POST 接口的完整 HTTP(S) URL。连接远程服务时使用 HTTPS。URL 中不能包含凭证、查询参数或片段。
- `model` 填写该接口实际提供的完整模型名。
- `api_key` 填写该接口的非空 Bearer 凭证。凭证只保存在私有文件中，勿提交到 Git。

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
