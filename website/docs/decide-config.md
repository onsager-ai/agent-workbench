---
title: Configure the model for awb decide
description: Set the System One endpoint, model, and credentials used to score advisory choices.
---

Configure `awb decide` with your provider's System One endpoint and exact model ID to score a list of choices. Your Worker settings in [workers.yml](./workers-config.md) are independent of this command.

## Create the config file {#config}

Save `decide.json` at `~/.config/agent-workbench/decide.json`. The command uses this path under the selected home, including with `awb --home PATH decide`. It does not use `XDG_CONFIG_HOME`.

On macOS and Linux, create the directory and a private file if you're setting it up for the first time.

```sh
mkdir -p ~/.config/agent-workbench
chmod 700 ~/.config/agent-workbench
(umask 077; touch ~/.config/agent-workbench/decide.json)
chmod 600 ~/.config/agent-workbench/decide.json
```

Edit the file and replace all three values with your provider's settings. On Windows, keep the file in a private user directory with restricted access.

```json
{
  "endpoint": "https://example-gateway.example/v1/systemone",
  "model": "example-decision-model",
  "api_key": "replace-with-your-private-key"
}
```

- `endpoint` is the full HTTP(S) URL for the System One POST. Use HTTPS for a remote provider. The URL cannot contain credentials, a query string, or a fragment.
- `model` is the provider's exact model name. Use the ID served by this endpoint.
- `api_key` is the nonempty bearer credential for that endpoint. Keep it in the private file and out of Git.

## Request a decision {#example}

```sh
awb decide <<'JSON'
{
  "state": "The documentation pull request has passed checks and is waiting for review.",
  "question": "What should I do next?",
  "options": ["wait for review", "request a review"]
}
JSON
```

Pass one JSON object or a nonempty array. Each object needs string values for `state` and `question`. Supply 1–255 distinct nonblank options, or omit `options` to use `prune`, `ignore`, `reply`, and `prioritize`. AWB returns a JSON array in input order, with `chosen`, `options` (each option's probability and score explanation), the reported `model`, and token `usage`.

Remove private details from the state, question, and options before sending them. AWB sends that text to the configured provider. Apply your own rules before acting on a result.

## System One response contract {#system-one}

Use a provider that implements TypeSafe's System One choice API. AWB sends one bearer-authenticated POST per item, with `model`, `state`, and `questions.decision` containing a choice request and randomly assigned criterion IDs.

The response must contain a string `model`, integer `usage.input_tokens` and `usage.output_tokens`, and `answers.decision` with `type: "choice"`, a `choice` ID, `confidence` from 0 to 1, and `probabilities` keyed by every criterion ID. Probabilities must be between 0 and 1 and sum to 1 within a tolerance of 0.05. The chosen ID must have the highest score. AWB maps the IDs back to your original option strings. [System One API](https://docs.typesafe.ai/api/system-one)

Each request has a 30-second timeout. If any request fails or returns an invalid response, the command exits with status `1`, writes a diagnostic to stderr, and emits no result array.
