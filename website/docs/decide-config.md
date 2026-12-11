---
title: Configure the model for awb decide
description: Set the System One endpoint, model, and credentials used to score advisory choices.
---

Configure `awb decide` with your provider's System One endpoint and exact model ID to score a list of choices.

## Configure the endpoint and key {#config}

Add this section to [your user config](./workers-config.md#files), normally `~/.awb/config.yml`.

If you include a `decide` section, both `endpoint` and `model` are required.

```yaml
version: 3
decide:
  endpoint: https://example-gateway.example/v1/systemone
  model: example-decision-model
  api_key_file: decide.key
```

- `endpoint` is the full HTTP(S) URL for the System One POST. Use HTTPS for a remote provider. The URL cannot contain credentials, a query string, or a fragment.
- `model` is the exact model ID served by that endpoint.
- `api_key_file` defaults to `decide.key` beside `config.yml`. Relative paths are resolved from the config directory. An absolute file path also works.

If you still use the legacy `decide.json`, `awb decide` reads it until `awb install` or `awb update` migrates the settings to `~/.awb/config.yml`, which `awb decide` then reads.

Save the bearer key as one nonempty line in the key file. AWB accepts one trailing LF or CRLF. Keep the key out of YAML and Git.

### macOS and Linux

AWB requires a regular file owned by the current user with mode `0600`. For the default path, create the file before adding the key in an editor.

```sh
mkdir -p ~/.awb
(umask 077; touch ~/.awb/decide.key)
chmod 600 ~/.awb/decide.key
```

### Windows

AWB checks that the key is a regular file. For owner-only access, create a new empty file as your own account, grant that account read and write access, and remove inherited permissions. In PowerShell, for the default path:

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

Verify that the displayed permissions grant access only to your account before adding the key in an editor. For an existing file, remove any other explicit grant with `icacls $awbKey /remove:g "<account>"` and check the permissions again.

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
