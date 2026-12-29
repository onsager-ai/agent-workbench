use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Harness {
    Claude,
    Codex,
    Antigravity,
    Copilot,
}

impl Harness {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "antigravity" => Some(Self::Antigravity),
            "copilot" => Some(Self::Copilot),
            _ => None,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::Copilot => "copilot",
        }
    }

    pub(crate) fn copilot_compatible(self, event: &Map<String, Value>) -> bool {
        self == Self::Copilot
            && event.get("hook_event_name").and_then(Value::as_str) == Some("PreToolUse")
    }

    pub(crate) fn hook_event(self, event: &Map<String, Value>) -> Option<&str> {
        match self {
            Self::Antigravity | Self::Copilot => Some("PreToolUse"),
            _ => match event.get("hook_event_name") {
                None | Some(Value::Null) => Some("PreToolUse"),
                Some(value) => value.as_str(),
            },
        }
    }

    pub(crate) fn raw_tool(self, event: &Map<String, Value>) -> Option<&str> {
        match self {
            Self::Antigravity => event.get("toolCall")?.get("name")?.as_str(),
            Self::Copilot if !self.copilot_compatible(event) => event.get("toolName")?.as_str(),
            _ => event.get("tool_name")?.as_str(),
        }
    }

    pub(crate) fn request(self, event: &Map<String, Value>) -> Result<Option<Request>, ()> {
        let raw = self.raw_tool(event).filter(|tool| !tool.is_empty());
        let Some(raw) = raw else {
            return if self == Self::Copilot {
                Err(())
            } else {
                Ok(None)
            };
        };
        if self == Self::Copilot {
            let compatible = self.copilot_compatible(event);
            let bash = if compatible { "Bash" } else { "bash" };
            if raw != bash && !raw.eq_ignore_ascii_case("powershell") {
                return Ok(None);
            }
            let args = event
                .get(if compatible { "tool_input" } else { "toolArgs" })
                .ok_or(())?;
            let args = match args {
                Value::String(text) => serde_json::from_str(text).map_err(|_| ())?,
                value => value.clone(),
            };
            if !args.is_object()
                || args
                    .get("command")
                    .and_then(Value::as_str)
                    .is_none_or(|s| s.trim().is_empty())
                || event
                    .get("cwd")
                    .and_then(Value::as_str)
                    .is_none_or(str::is_empty)
            {
                return Err(());
            }
            return Ok(Some(Request {
                tool: raw.to_owned(),
                input: args,
            }));
        }
        let input = if self == Self::Antigravity {
            let mut args = event
                .get("toolCall")
                .and_then(|call| call.get("args"))
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            args.remove("toolSummary");
            Value::Object(args)
        } else {
            event
                .get("tool_input")
                .cloned()
                .unwrap_or_else(|| json!({}))
        };
        Ok(Some(Request {
            tool: normalize_tool(raw),
            input,
        }))
    }

    pub(crate) fn allow(self, context: &str) -> Option<Value> {
        match self {
            Self::Copilot => None,
            Self::Antigravity if context.is_empty() => Some(json!({"decision": "allow"})),
            Self::Antigravity => Some(json!({"decision": "allow", "reason": context})),
            _ if context.is_empty() => None,
            _ => Some(additional_context("PreToolUse", context)),
        }
    }

    pub(crate) fn deny(self, reason: &str) -> Value {
        match self {
            Self::Antigravity => json!({"decision": "deny", "reason": reason}),
            Self::Copilot => {
                json!({"permissionDecision": "deny", "permissionDecisionReason": reason})
            }
            _ => json!({"hookSpecificOutput": {
                "hookEventName": "PreToolUse", "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }}),
        }
    }

    pub(crate) fn rewrite(self, updated: Value, overwrite: Value, context: &str) -> Value {
        if self == Self::Antigravity {
            let mut reply = json!({"decision": "allow", "overwrite": overwrite});
            if !context.is_empty() {
                reply["reason"] = json!(context);
            }
            return reply;
        }
        let mut reply = json!({"hookEventName": "PreToolUse", "updatedInput": updated});
        if self == Self::Codex {
            reply["permissionDecision"] = json!("allow");
        }
        if !context.is_empty() {
            reply["additionalContext"] = json!(context);
        }
        json!({"hookSpecificOutput": reply})
    }
}

pub(crate) fn additional_context(event: &str, context: &str) -> Value {
    json!({"hookSpecificOutput": {"hookEventName": event, "additionalContext": context}})
}

pub(crate) fn normalize_tool(raw: &str) -> String {
    if let Some((server, route)) = raw
        .strip_prefix("mcp__")
        .and_then(|tool| tool.split_once("__"))
    {
        // Retain the mixed spelling accepted in qualified tool names.
        let server = if server == "t3-code_direct" {
            Some("t3_code_direct")
        } else {
            canonical_t3_server(server)
        };
        if let Some(server) = server {
            return format!("mcp__{server}__{route}");
        }
    } else if let Some(route) = raw.strip_prefix("mcp_t3-code_") {
        return format!("mcp__t3_code__{route}");
    }
    raw.to_owned()
}

fn canonical_t3_server(server: &str) -> Option<&'static str> {
    match server {
        "t3-code" | "t3_code" => Some("t3_code"),
        "t3-code-direct" | "t3_code_direct" => Some("t3_code_direct"),
        _ => None,
    }
}

pub(crate) fn is_t3_server(server: &str) -> bool {
    canonical_t3_server(server).is_some()
}

pub(crate) fn route(tool: &str) -> &str {
    ["mcp__t3_code_direct__", "mcp__t3_code__", "mcp_t3_code_"]
        .into_iter()
        .find_map(|prefix| tool.strip_prefix(prefix))
        .unwrap_or(tool)
}

fn t3_route(raw: &str) -> String {
    if raw.starts_with("mcp_")
        || matches!(
            raw,
            "Bash"
                | "PowerShell"
                | "exec_command"
                | "apply_patch"
                | "run_command"
                | "call_mcp_tool"
        )
    {
        normalize_tool(raw)
    } else {
        format!("mcp__t3_code__{raw}")
    }
}

#[derive(Debug)]
pub(crate) struct Request {
    pub(crate) tool: String,
    pub(crate) input: Value,
}

pub(crate) enum Children {
    None,
    Wrapped {
        request: Request,
        path: Vec<&'static str>,
    },
    Batch {
        requests: Vec<Request>,
        field: &'static str,
    },
}

impl Request {
    pub(crate) fn t3_wrapper(&self) -> bool {
        matches!(
            self.tool.as_str(),
            "mcp__t3_code__tool_call" | "mcp__t3_code_direct__tool_call"
        ) || (self.tool == "call_mcp_tool"
            && self
                .input
                .get("ServerName")
                .and_then(Value::as_str)
                .is_some_and(is_t3_server))
    }

    pub(crate) fn children(&self) -> Result<Children, ()> {
        if self.t3_wrapper() {
            let (container, names, fields, mut path) = if self.tool == "call_mcp_tool" {
                let target = self
                    .input
                    .get("ToolName")
                    .and_then(Value::as_str)
                    .ok_or(())?;
                let target = valid_tool(target)?;
                let arguments = self.input.get("Arguments");
                if target != "tool_call" {
                    let tool = t3_route(target);
                    let input = arguments.cloned().unwrap_or_else(|| json!({}));
                    validate_wrapped_input(&tool, &input)?;
                    return Ok(Children::Wrapped {
                        request: Request { tool, input },
                        path: vec!["Arguments"],
                    });
                }
                (
                    arguments.ok_or(())?,
                    &["name"][..],
                    &["arguments"][..],
                    vec!["Arguments"],
                )
            } else {
                (
                    &self.input,
                    &["name", "tool", "tool_name"][..],
                    &["arguments", "args", "input"][..],
                    Vec::new(),
                )
            };
            let (_, tool) = pick(container, names)?.ok_or(())?;
            let tool = t3_route(valid_tool(tool.as_str().ok_or(())?)?);
            let (field, input) = pick(container, fields)?.unwrap_or(("arguments", &Value::Null));
            validate_wrapped_input(&tool, input)?;
            path.push(field);
            return Ok(Children::Wrapped {
                request: Request {
                    tool,
                    input: input.clone(),
                },
                path,
            });
        }

        let tool = self.tool.rsplit("__").next().unwrap_or(&self.tool);
        if !matches!(
            tool,
            "batch"
                | "batch_tools"
                | "batch_tool_call"
                | "parallel"
                | "parallel_tool_calls"
                | "multi_tool"
                | "multi_tool_use"
                | "multi_tool_use.parallel"
        ) {
            return Ok(Children::None);
        }
        let (field, members) =
            pick(&self.input, &["calls", "tools", "requests", "tool_uses"])?.ok_or(())?;
        let entries = members
            .as_array()
            .filter(|entries| entries.len() <= 64)
            .ok_or(())?;
        let requests = entries
            .iter()
            .map(|member| {
                let (_, name) =
                    pick(member, &["name", "tool_name", "tool", "recipient_name"])?.ok_or(())?;
                let name = valid_tool(name.as_str().ok_or(())?)?;
                let name = name.strip_prefix("functions.").unwrap_or(name);
                let (_, input) = pick(
                    member,
                    &["args", "input", "tool_input", "arguments", "parameters"],
                )?
                .ok_or(())?;
                Ok(Self {
                    tool: normalize_tool(name),
                    input: input.clone(),
                })
            })
            .collect::<Result<Vec<_>, ()>>()?;
        Ok(Children::Batch { requests, field })
    }

    pub(crate) fn commands(&self, harness: Harness) -> Vec<&str> {
        let fields: &[&str] = match (harness, self.tool.as_str()) {
            (Harness::Antigravity, "run_command") => &["CommandLine"],
            (_, "exec_command") => &["command", "cmd"],
            (_, "Bash" | "bash" | "PowerShell" | "powershell") => &["command"],
            (Harness::Copilot, _) if self.tool.eq_ignore_ascii_case("powershell") => &["command"],
            _ => &[],
        };
        let mut commands = Vec::new();
        for field in fields {
            if let Some(command) = self.input.get(*field).and_then(Value::as_str) {
                if !commands.contains(&command) {
                    commands.push(command);
                }
            }
        }
        commands
    }

    pub(crate) fn cwd(&self, cwd: &Path) -> PathBuf {
        let dir = match self.tool.as_str() {
            "exec_command" => self.input.get("workdir"),
            "run_command" => self.input.get("Cwd"),
            // The file adapters also accept relative edit paths.
            "Edit"
            | "Write"
            | "NotebookEdit"
            | "MultiEdit"
            | "write_to_file"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "write_file"
            | "edit_file"
            | "create_file"
            | "delete_file"
            | "file_delete"
            | "client_edit_file" => self
                .input
                .get("workdir")
                .filter(|value| !value.is_null())
                .or_else(|| self.input.get("Cwd")),
            _ => None,
        };
        dir.and_then(Value::as_str)
            .map_or_else(|| cwd.to_path_buf(), |dir| cwd.join(dir))
    }
}

fn validate_wrapped_input(tool: &str, input: &Value) -> Result<(), ()> {
    if input.is_null() || input.is_object() || (tool == "apply_patch" && input.is_string()) {
        Ok(())
    } else {
        Err(())
    }
}

fn pick<'a>(
    input: &'a Value,
    keys: &[&'static str],
) -> Result<Option<(&'static str, &'a Value)>, ()> {
    let mut result: Option<(&str, &Value)> = None;
    for &key in keys {
        let Some(value) = input.get(key) else {
            continue;
        };
        if result.is_some_and(|(_, previous)| previous != value) {
            return Err(());
        }
        if result.is_none() {
            result = Some((key, value));
        }
    }
    Ok(result)
}

fn valid_tool(raw: &str) -> Result<&str, ()> {
    let raw = raw.trim();
    if raw.is_empty()
        || !raw
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
    {
        return Err(());
    }
    Ok(raw)
}

pub(crate) struct PromptInspection<'a> {
    pub(crate) message_id: Option<&'a str>,
    pub(crate) sender_thread_id: Option<&'a str>,
    pub(crate) reason: Option<&'static str>,
}

pub(crate) fn inspect_prompt(prompt: &str) -> PromptInspection<'_> {
    const TOOL_NOTE: &str = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
    let mut lines: Vec<_> = prompt.lines().collect();
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }
    let line = lines.first().copied().unwrap_or_default();
    let sender = agent_note(line);
    let preamble = lines.get(1) == Some(&"") && (sender.is_some() || line == TOOL_NOTE);
    let footer = triage_footer(&lines);
    let reason = if !preamble {
        Some("owner/no-preamble")
    } else if let Some((_, kind)) = footer {
        if matches!(
            kind,
            "decision-request" | "blocked" | "review-request" | "alert" | "result"
        ) {
            Some("protected-kind")
        } else {
            let body = lines[2..lines.len() - 1].join("\n");
            let body = body.trim().to_ascii_lowercase();
            let body = body.strip_suffix(['.', '!']).unwrap_or(&body);
            (kind != "status"
                && !matches!(
                    body,
                    "ack"
                        | "acknowledged"
                        | "got it"
                        | "noted"
                        | "received"
                        | "thanks"
                        | "thank you"
                ))
            .then_some("no-local-match")
        }
    } else {
        Some("no-valid-footer")
    };
    PromptInspection {
        message_id: footer.map(|(id, _)| id),
        sender_thread_id: preamble.then_some(sender).flatten(),
        reason,
    }
}

fn agent_note(line: &str) -> Option<&str> {
    let line = line
        .strip_prefix("[T3 Code: the agent in T3 thread \"")?
        .strip_suffix(" sent this message, not the user.]")?;
    let (thread, tail) = line.split_once('"')?;
    if !triage_id(thread, 160) {
        return None;
    }
    if tail.is_empty() {
        return Some(thread);
    }
    let environment = tail
        .strip_prefix(" on linked environment \"")?
        .strip_suffix('"')?;
    triage_id(environment, 160).then_some(thread)
}

fn triage_id(value: &str, cap: usize) -> bool {
    !value.is_empty()
        && value.len() <= cap
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-'))
}

fn triage_footer<'a>(lines: &[&'a str]) -> Option<(&'a str, &'a str)> {
    let footer = lines.last()?.strip_prefix("-- WB_MSG ")?;
    let markers = lines
        .iter()
        .filter(|line| {
            line.trim_start_matches([' ', '\t'])
                .strip_prefix("-- WB_MSG")
                .is_some_and(|tail| {
                    !tail.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
                })
        })
        .count();
    if markers != 1 {
        return None;
    }
    let mut fields = std::collections::BTreeMap::new();
    for token in footer.split(' ') {
        let (key, value) = token.split_once('=')?;
        if !matches!(
            key,
            "from" | "kind" | "sent" | "id" | "re" | "eta" | "goal" | "sig_v" | "kid" | "sig"
        ) || value.is_empty()
            || value.chars().any(char::is_whitespace)
            || fields.insert(key, value).is_some()
        {
            return None;
        }
    }
    let (environment, source) = fields.get("from")?.split_once('/')?;
    if !triage_id(environment, 160) || !triage_id(source, 160) {
        return None;
    }
    let id = *fields.get("id")?;
    let kind = *fields.get("kind")?;
    let reply = *fields.get("re")?;
    let receipt = |value: &str| {
        value.rsplit_once(':').is_some_and(|(prefix, number)| {
            triage_id(prefix, 8)
                && (1..=16).contains(&number.len())
                && !number.starts_with('0')
                && number.bytes().all(|byte| byte.is_ascii_digit())
        })
    };
    let prefix = source.get(source.len().saturating_sub(8)..)?;
    if kind.len() > 32
        || !kind.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        || !kind
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
        || !receipt(id)
        || !id
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with(':'))
        || (reply != "none" && !receipt(reply))
        || fields.get("sent").is_some_and(|sent| !valid_minute(sent))
    {
        return None;
    }
    Some((id, kind))
}

fn valid_minute(sent: &str) -> bool {
    if sent.len() != 17
        || !sent
            .bytes()
            .enumerate()
            .all(|(position, byte)| match position {
                4 | 7 => byte == b'-',
                10 => byte == b'T',
                13 => byte == b':',
                16 => byte == b'Z',
                _ => byte.is_ascii_digit(),
            })
    {
        return false;
    }
    let number = |start, end| sent[start..end].parse::<u8>().ok();
    let valid = || {
        let month = time::Month::try_from(number(5, 7)?).ok()?;
        let _ =
            time::Date::from_calendar_date(sent[..4].parse().ok()?, month, number(8, 10)?).ok()?;
        time::Time::from_hms(number(11, 13)?, number(14, 16)?, 0).ok()
    };
    valid().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_tools_with_a_working_directory_resolve_it_from_input() {
        let cwd = Path::new("checkout");
        for (tool, input, expected) in [
            ("exec_command", json!({"workdir": "shell"}), "shell"),
            ("run_command", json!({"Cwd": "shell"}), "shell"),
            ("Write", json!({"workdir": "files"}), "files"),
            ("write_to_file", json!({"Cwd": "files"}), "files"),
            ("exec_command", json!({"Cwd": "elsewhere"}), ""),
            ("run_command", json!({"workdir": "elsewhere"}), ""),
            ("Read", json!({"workdir": "elsewhere"}), ""),
        ] {
            let request = Request {
                tool: tool.into(),
                input,
            };
            assert_eq!(request.cwd(cwd), cwd.join(expected), "{tool}");
        }
        for tool in [
            "mcp__t3_code_direct__t3_thread_send",
            "mcp__t3_code__delegate_task",
            "spawn_agent",
            "mcp__t3_code__tool_call",
            "call_mcp_tool",
            "multi_tool_use.parallel",
            "mcp__other__exec_command",
        ] {
            let request = Request {
                tool: tool.into(),
                input: json!({"workdir": "elsewhere", "Cwd": "elsewhere"}),
            };
            assert_eq!(request.cwd(cwd), cwd, "{tool}");
        }
    }

    #[test]
    fn wrapped_patch_keeps_its_text_input() {
        let request = Request {
            tool: "mcp__t3_code__tool_call".into(),
            input: json!({"name": "apply_patch", "arguments": "patch text"}),
        };
        let Children::Wrapped { request, path } = request.children().unwrap() else {
            panic!("expected a wrapped request");
        };
        assert_eq!(request.tool, "apply_patch");
        assert_eq!(request.input, "patch text");
        assert_eq!(path, ["arguments"]);
    }

    #[test]
    fn safe_pretool_response_preserves_native_permissions() {
        assert!(Harness::Claude.allow("").is_none());
        assert!(Harness::Codex.allow("").is_none());
        assert!(Harness::Copilot.allow("warning").is_none());
        assert_eq!(
            Harness::Antigravity.allow(""),
            Some(json!({"decision": "allow"}))
        );
    }

    #[test]
    fn rewrites_follow_harness_protocol() {
        let input = json!({"original": true, "rewritten": true});
        let overwrite = json!({"rewritten": true});
        assert_eq!(
            Harness::Claude.rewrite(input.clone(), overwrite.clone(), "warning"),
            json!({"hookSpecificOutput": {
                "hookEventName": "PreToolUse", "updatedInput": input, "additionalContext": "warning",
            }}),
        );
        assert_eq!(
            Harness::Codex.rewrite(input.clone(), overwrite.clone(), ""),
            json!({"hookSpecificOutput": {
                "hookEventName": "PreToolUse", "permissionDecision": "allow", "updatedInput": input,
            }}),
        );
        assert_eq!(
            Harness::Antigravity.rewrite(input, overwrite, ""),
            json!({"decision": "allow", "overwrite": {"rewritten": true}}),
        );
    }

    #[test]
    fn copilot_powershell_compatibility_uses_native_fields() {
        for name in ["PowerShell", "powershell", "POWERSHELL"] {
            let event = json!({
                "hook_event_name": "PreToolUse", "tool_name": name,
                "tool_input": {"command": "Get-Location"}, "cwd": "/project",
            });
            let request = Harness::Copilot
                .request(event.as_object().unwrap())
                .unwrap()
                .unwrap();
            assert_eq!(request.commands(Harness::Copilot), ["Get-Location"]);
        }
        let event = json!({"toolName": "read_file", "toolArgs": "unparsed"});
        assert!(Harness::Copilot
            .request(event.as_object().unwrap())
            .unwrap()
            .is_none());
    }
}
