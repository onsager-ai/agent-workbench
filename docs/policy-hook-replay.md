# Offline policy hook replay

Run one synthetic fixture at a time from a trusted checkout on POSIX with Node.js 22.20 or newer.

```sh
node tests/helpers/replay-policy-hook.mjs < fixture.json
```

```json
{
  "context": { "host": "claude", "role": "worker" },
  "event": {
    "hook_event_name": "PreToolUse",
    "session_id": "example-session",
    "agent_id": "example-worker",
    "cwd": "/recorded/workspace",
    "tool_name": "Bash",
    "tool_input": { "command": "pwd" }
  }
}
```

Use the native Claude or Codex PreToolUse envelope. Worker fixtures require native Worker markers. For a Manager, add a nonempty `event.turn_id` plus boolean `context.approved` and nonnegative integer `context.workCount` from before the call. Use role `standalone` for unenrolled top-level Codex. Only the PreToolUse fields consumed by the hook are forwarded. A tool `workdir` or `Cwd`, when supplied, must match the recorded event cwd.

The runner uses the checkout's distributed Worker policy. It maps the recorded cwd to an empty workspace in a private temporary directory. Paths embedded in tool input keep their original spelling. Files outside the synthetic directory appear absent to the hook's filesystem probes. State and denial audit files are disposable. The runner passes an explicit environment to a Node process with filesystem and subprocess permissions restricted. It never executes the requested tool. If the hook needs a Git or GitHub process to resolve a decision, the runner reports `unsupported` without making the lookup.

An allow or deny exits zero and prints one JSON object containing `decision` and `ruleId`. The hook may return no output for an allow and does not emit an allow rule ID. Denial rule IDs come from the native hook's audit record. The runner reports `malformed`, `missing-context`, `unsupported`, or `internal-error` under the `error` key with exit code 1. An approval prompt has no binary verdict and is reported as unsupported.

Keep recorded inputs private. This runner describes the hook under the supplied synthetic context. A historical comparison needs exact native events and the state each rule depends on, including the harness, effective policy, enrollment and turn state as applicable. Historical hook versions without the evaluation error callback are outside this runner's scope.
