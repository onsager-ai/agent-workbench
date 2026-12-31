//! Native registration and exact, position-sensitive Codex trust.
use super::*;
use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{json, value::RawValue, Map};
use toml_edit::{DocumentMut, Item, TableLike};

const CLAUDE_T3_SEND: &str = "^mcp__t3[-_]code(?:_direct)?__t3_thread_send$";
const CODEX_DIRECT_DELEGATION: &str = "^mcp__t3_code_direct__(delegate_task|t3_thread_launch|t3_thread_configure|create_threads|schedule_task)$";
const CODEX_DIRECT_OBSERVATION: &str = "^mcp__t3_code_direct__t3_thread_(list|read)$";
const CODEX_COMBINED: &str = "^mcp__t3_code_direct__(delegate_task|t3_thread_(list|read|launch|configure)|create_threads|schedule_task)$";
const CODEX_SEND_V060: &str = "mcp__t3_code__t3_thread_send";
const CODEX_DIRECT_SEND_V060: &str = "^mcp__t3_code_direct__t3_thread_send$";
const CODEX_DELIVERY: &str = "^mcp__t3_code__t3_(thread_send(?:_attachments)?|queue)$";
const CODEX_DIRECT_DELIVERY: &str =
    "^mcp__t3_code_direct__t3_(thread_send(?:_attachments)?|queue)$";
const CODEX_MATCHERS: &[&str] = &[
    "Agent|spawn_agent",
    "Bash",
    "mcp__t3_code__delegate_task",
    CODEX_DELIVERY,
    "mcp__t3_code__t3_thread_launch",
    "mcp__t3_code__t3_thread_configure",
    "mcp__t3_code__schedule_task",
    "mcp__t3_code__create_threads",
    "mcp__t3_code__watch_pull_request",
    "mcp__t3_code__preview_.*",
    "mcp__t3_code__t3_preview_.*",
    "mcp__t3_code_direct__(preview_|t3_preview_).*",
    "^apply_patch$",
    CODEX_DIRECT_DELEGATION,
    "^mcp__t3_code_direct__watch_pull_request$",
    "^exec_command$",
    CODEX_DIRECT_DELIVERY,
    "^mcp__t3_code__tool_call$",
    "^mcp__t3_code_direct__tool_call$",
    "mcp__t3_code__t3_thread_(list|read)",
    CODEX_DIRECT_OBSERVATION,
    "^(?:mcp__t3_code(?:_direct)?__)?request_secret$",
    "^mcp__t3_code(?:_direct)?__t3_environment_(?:un)?link$",
    "^mcp__t3_code(?:_direct)?__run_scheduled_task_now$",
    "^ScheduleWakeup$",
    "^mcp__t3_code(?:_direct)?__delete_scheduled_task$",
];
const POWERSHELL: &str = "^(PowerShell|powershell)$";
const CODEX_EVENTS: &[&str] = &[
    "PreToolUse",
    "Stop",
    "UserPromptSubmit",
    "PreModelRequest",
    "PostModelRequest",
    "PermissionRequest",
    "PostToolUse",
    "PreCompact",
    "PostCompact",
    "SessionStart",
    "SessionEnd",
    "SubagentStart",
    "SubagentStop",
    "Interrupt",
];
pub(super) const ANTIGRAVITY_MATCHER_V060: &str = concat!(
    "^(write_file|edit_file|create_file|delete_file|file_delete|client_edit_file|",
    "schedule|manage_task|manage_subagents|run_command|write_to_file|replace_file_content|",
    "multi_replace_file_content|generate_image|view_file|list_dir|find_by_name|grep_search|read_url_content|",
    "mcp_t3-code_(delegate_task|t3_thread_(list|read|send|launch|configure)|create_threads|schedule_task|",
    "watch_pull_request|(t3_)?preview_.+)|invoke_subagent|define_subagent|swarm|run_workflow|",
    "(?:mcp_t3-code_)?t3_environment_(?:un)?link|t3_thread_send|ask_question|",
    "(?:mcp_t3-code_)?request_secret|mcp_t3-code_tool_call|call_mcp_tool|",
    "mcp_t3-code_(?:run_scheduled_task_now|delete_scheduled_task))$",
);
const ANTIGRAVITY_MATCHER: &str = concat!(
    "^(write_file|edit_file|create_file|delete_file|file_delete|client_edit_file|",
    "schedule|manage_task|manage_subagents|run_command|write_to_file|replace_file_content|",
    "multi_replace_file_content|generate_image|view_file|list_dir|find_by_name|grep_search|read_url_content|",
    "mcp_t3-code_(delegate_task|t3_thread_(list|read|launch|configure)|create_threads|schedule_task|",
    "watch_pull_request|(t3_)?preview_.+)|invoke_subagent|define_subagent|swarm|run_workflow|",
    "(?:mcp_t3-code_)?t3_environment_(?:un)?link|",
    "(?:mcp_t3-code_)?t3_(thread_send(?:_attachments)?|queue)|ask_question|",
    "(?:mcp_t3-code_)?request_secret|mcp_t3-code_tool_call|call_mcp_tool|",
    "mcp_t3-code_(?:run_scheduled_task_now|delete_scheduled_task))$",
);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Client {
    Claude,
    Codex,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Hook {
    client: Client,
    event: String,
    entry: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Trust {
    key: String,
    hash: String,
    text: String,
}

#[cfg(target_os = "linux")]
impl Trust {
    pub(super) fn identity(&self) -> (&str, &str) {
        (&self.key, &self.hash)
    }
}

pub(super) fn shell_quote(text: &str) -> String {
    if !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&byte))
    {
        text.to_owned()
    } else {
        format!("'{}'", text.replace('\'', "'\"'\"'"))
    }
}

#[cfg(windows)]
fn powershell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn command(scope: &Scope, executable: &Path, harness: &str) -> Result<String> {
    let executable = path_text(executable)?;
    let home = path_text(&scope.home)?;
    let args = [executable.as_str(), "hook", harness, "--home", &home];
    #[cfg(unix)]
    {
        Ok(args
            .into_iter()
            .map(shell_quote)
            .collect::<Vec<_>>()
            .join(" "))
    }
    #[cfg(windows)]
    {
        // Codex can use cmd.exe or PowerShell. Encode the inner command, whose
        // Windows paths may contain spaces, apostrophes and percent signs.
        let powershell = env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())
            + r"\System32\WindowsPowerShell\v1.0\powershell.exe";
        if !powershell
            .as_bytes()
            .get(1..3)
            .is_some_and(|part| part == b":\\")
            || !powershell
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b":\\_.-".contains(&byte))
        {
            return Err("Windows hooks require a shell-safe path to system PowerShell".into());
        }
        let line = format!(
            "& {}; if ($?) {{ exit 0 }}; if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}; exit 1",
            args.into_iter()
                .map(powershell_quote)
                .collect::<Vec<_>>()
                .join(" ")
        );
        let encoded = STANDARD.encode(
            line.encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        Ok(format!(
            "{powershell} -NoLogo -NoProfile -NonInteractive -EncodedCommand {encoded}"
        ))
    }
}

fn entry(matcher: Option<&str>, handler: &Value) -> Value {
    let mut entry = json!({"hooks":[handler]});
    if let Some(matcher) = matcher {
        entry["matcher"] = json!(matcher);
    }
    entry
}

fn desired(scope: &Scope, executable: &Path) -> Result<Vec<Hook>> {
    let claude = json!({"type":"command","command":command(scope, executable, "claude")?});
    let codex =
        json!({"type":"command","command":command(scope, executable, "codex")?,"timeout":30});
    let mut hooks = Vec::new();
    for (event, matcher) in [
        ("PreToolUse", Some(".*")),
        ("UserPromptSubmit", None),
        ("PostToolUse", Some("Agent|Task")),
        ("PostToolUse", Some(CLAUDE_T3_SEND)),
        ("Stop", None),
    ] {
        hooks.push(Hook {
            client: Client::Claude,
            event: event.into(),
            entry: entry(matcher, &claude),
        });
    }
    for matcher in CODEX_MATCHERS
        .iter()
        .copied()
        .chain(cfg!(windows).then_some(POWERSHELL))
    {
        hooks.push(Hook {
            client: Client::Codex,
            event: "PreToolUse".into(),
            entry: entry(Some(matcher), &codex),
        });
    }
    for event in ["Stop", "UserPromptSubmit"] {
        hooks.push(Hook {
            client: Client::Codex,
            event: event.into(),
            entry: entry(None, &codex),
        });
    }
    Ok(hooks)
}

pub(super) fn desired_antigravity(scope: &Scope, executable: &Path) -> Result<Value> {
    antigravity_group(scope, executable, ANTIGRAVITY_MATCHER)
}

fn antigravity_group(scope: &Scope, executable: &Path, matcher: &str) -> Result<Value> {
    let handler = json!({"type":"command","command":command(scope, executable, "antigravity")?});
    Ok(json!({"enabled":true,"PreToolUse":[entry(Some(matcher), &handler)]}))
}

pub(super) fn implicit_antigravity(
    scope: &Scope,
    state: &State,
    executable: &Path,
) -> Result<Value> {
    // Operator-owned workspace roots carry no group in state. The canonical
    // Codex registrations identify which matcher that installer wrote.
    let matcher = if has_v060_matchers(state) {
        ANTIGRAVITY_MATCHER_V060
    } else {
        ANTIGRAVITY_MATCHER
    };
    antigravity_group(scope, executable, matcher)
}

fn has_v060_matchers(state: &State) -> bool {
    state.hooks.iter().any(|hook| {
        hook.client == Client::Codex
            && hook.event == "PreToolUse"
            && hook.entry["matcher"] == CODEX_SEND_V060
    })
}

fn v060_delivery_matcher(matcher: Option<&str>) -> Option<&'static str> {
    match matcher {
        Some(CODEX_DELIVERY) => Some(CODEX_SEND_V060),
        Some(CODEX_DIRECT_DELIVERY) => Some(CODEX_DIRECT_SEND_V060),
        _ => None,
    }
}

fn use_v060_matchers(hooks: &mut [Hook]) {
    for hook in hooks {
        if let Some(matcher) = v060_delivery_matcher(hook.entry["matcher"].as_str()) {
            hook.entry["matcher"] = json!(matcher);
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn publish_v060_test_hooks(scope: &Scope, state: &mut State) -> Result<()> {
    state.hooks = desired(scope, &state.executable)?;
    use_v060_matchers(&mut state.hooks);
    for (client, target) in [(Client::Claude, CLAUDE), (Client::Codex, CODEX)] {
        let hooks = plan_client(
            scope,
            client,
            &json!({}),
            &[],
            &state.hooks,
            &state.executable,
        )?;
        publish(
            &scope.path(target)?,
            &Snapshot::file(&json_bytes(&hooks)?, 0o600),
        )?;
        state.created_registrations.insert(target.into());
    }
    Ok(())
}

fn desired_copilot(scope: &Scope, executable: &Path) -> Result<Value> {
    Ok(json!({"version":1,"hooks":{"preToolUse":[{
        "type":"command","matcher":"bash|powershell","exec":path_text(executable)?,
        "args":["hook","copilot","--home",path_text(&scope.home)?]
    }]}}))
}

pub(super) fn validate_state(scope: &Scope, state: &State) -> Result<()> {
    let mut canonical = desired(scope, &state.executable)?;
    if state.hooks != canonical {
        use_v060_matchers(&mut canonical);
        if state.hooks != canonical {
            return Err(
                "installed hook ownership does not match the canonical release registrations"
                    .into(),
            );
        }
    }
    if let Some(group) = &state.antigravity {
        if *group != implicit_antigravity(scope, state, &state.executable)? {
            return Err("invalid Antigravity ownership state".into());
        }
    }
    if let Some(config) = &state.copilot {
        if *config != desired_copilot(scope, &state.executable)? {
            return Err("invalid Copilot ownership state".into());
        }
    }
    workspace::validate_state(scope, state)?;
    let file = path_text(&scope.home.join(CODEX))?;
    let mut keys = BTreeSet::new();
    for record in &state.trust {
        let suffix = record
            .key
            .strip_prefix(&file)
            .and_then(|rest| rest.strip_prefix(':'))
            .ok_or("invalid managed Codex trust path")?;
        let mut parts = suffix.split(':');
        if !matches!(
            parts.next(),
            Some("pre_tool_use" | "stop" | "user_prompt_submit")
        ) || parts
            .next()
            .and_then(|part| part.parse::<usize>().ok())
            .is_none()
            || parts.next() != Some("0")
            || parts.next().is_some()
            || !keys.insert(&record.key)
            || !record.hash.strip_prefix("sha256:").is_some_and(is_digest)
            || !valid_chunk(record)
        {
            return Err("invalid managed Codex trust ownership".into());
        }
    }
    Ok(())
}

// Reject ambiguous objects before using a parsed entry to assign trust or remove
// ownership. Serde's Value normally accepts duplicate keys, retaining the last.
struct Unique(Value);

fn unique_value(raw: &RawValue) -> serde_json::Result<Value> {
    if raw.get().starts_with(['{', '[']) {
        serde_json::from_str::<Unique>(raw.get()).map(|Unique(value)| value)
    } else {
        // Preserve the exact numeric token, including integers larger than a
        // double can represent and numbers written with an exponent.
        serde_json::from_str(raw.get())
    }
}

impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Walk;
        impl<'de> Visitor<'de> for Walk {
            type Value = Unique;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON object or array without duplicate object keys")
            }

            fn visit_seq<S: SeqAccess<'de>>(
                self,
                mut seq: S,
            ) -> std::result::Result<Unique, S::Error> {
                let mut items = Vec::new();
                while let Some(raw) = seq.next_element::<&'de RawValue>()? {
                    items.push(unique_value(raw).map_err(de::Error::custom)?);
                }
                Ok(Unique(Value::Array(items)))
            }

            fn visit_map<M: MapAccess<'de>>(
                self,
                mut map: M,
            ) -> std::result::Result<Unique, M::Error> {
                let mut items = Map::new();
                while let Some((key, raw)) = map.next_entry::<String, &'de RawValue>()? {
                    let value = unique_value(raw).map_err(de::Error::custom)?;
                    if items.insert(key, value).is_some() {
                        return Err(de::Error::custom("duplicate JSON object key"));
                    }
                }
                Ok(Unique(Value::Object(items)))
            }
        }
        d.deserialize_any(Walk)
    }
}

pub(super) fn checked_json(bytes: &[u8], label: &str) -> Result<Value> {
    // Check the complete document first with serde's recursion limit. The
    // duplicate-key pass uses the borrowed tokens after that bounded parse.
    let _: Value = serde_json::from_slice(bytes).map_err(|_| format!("invalid JSON in {label}"))?;
    let Unique(value) = serde_json::from_slice(bytes)
        .map_err(|_| format!("invalid or ambiguous JSON in {label}"))?;
    if !value.is_object() {
        return Err(format!("expected a JSON object in {label}"));
    }
    Ok(value)
}

fn optional(handler: &Value, field: &str, test: impl Fn(&Value) -> bool) -> bool {
    handler
        .get(field)
        .is_none_or(|value| value.is_null() || test(value))
}

fn valid_mcp_arg(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Number(number) => !number.is_u64() || number.as_i64().is_some(),
        Value::Array(values) => values.iter().all(valid_mcp_arg),
        Value::Object(values) => values.values().all(valid_mcp_arg),
        _ => true,
    }
}

fn valid_codex_handler(handler: &Value) -> bool {
    let common = || {
        optional(handler, "timeout", Value::is_u64)
            && optional(handler, "additionalContextLimit", Value::is_u64)
            && optional(handler, "statusMessage", Value::is_string)
            && optional(handler, "onFailure", |value| {
                matches!(value.as_str(), Some("continue" | "block"))
            })
    };
    match handler["type"].as_str() {
        Some("command") => {
            common()
                && handler["command"].is_string()
                && optional(handler, "commandWindows", Value::is_string)
                && optional(handler, "command_windows", Value::is_string)
                && (handler.get("commandWindows").is_none()
                    || handler.get("command_windows").is_none())
                && handler.get("async").is_none_or(Value::is_boolean)
        }
        Some("mcp_tool") => {
            common()
                && handler["server"].is_string()
                && handler["tool"].is_string()
                && handler
                    .get("input")
                    .is_none_or(|value| value.is_object() && valid_mcp_arg(value))
        }
        Some("prompt" | "agent") => true,
        _ => false,
    }
}

fn validate_codex(root: &Value) -> Result<()> {
    if root
        .as_object()
        .unwrap()
        .keys()
        .any(|key| !matches!(key.as_str(), "description" | "hooks"))
        || !optional(root, "description", Value::is_string)
    {
        return Err("invalid root fields in Codex hooks.json".into());
    }
    let Some(hooks) = root.get("hooks") else {
        return Ok(());
    };
    let hooks = hooks.as_object().ok_or("invalid Codex hooks object")?;
    for event in CODEX_EVENTS {
        if let Some(groups) = hooks.get(*event) {
            let valid = groups.as_array().is_some_and(|groups| {
                groups.iter().all(|group| {
                    group.is_object()
                        && optional(group, "matcher", Value::is_string)
                        && group.get("hooks").is_none_or(|handlers| {
                            handlers
                                .as_array()
                                .is_some_and(|handlers| handlers.iter().all(valid_codex_handler))
                        })
                })
            });
            if !valid {
                return Err(format!("invalid native Codex hook entries for {event}"));
            }
        }
    }
    Ok(())
}

fn groups<'a>(root: &'a Value, event: &str) -> &'a [Value] {
    root["hooks"][event].as_array().map_or(&[], Vec::as_slice)
}

fn same_slot(a: &Hook, b: &Hook) -> bool {
    // Locate the full owned entry before replacing it at its Codex trust index.
    a.client == b.client
        && a.event == b.event
        && (a.entry["matcher"] == b.entry["matcher"]
            || (a.client == Client::Codex
                && a.event == "PreToolUse"
                && v060_delivery_matcher(b.entry["matcher"].as_str())
                    .is_some_and(|matcher| a.entry["matcher"] == matcher)))
}

fn locate(groups: &[Value], entry: &Value) -> Result<Option<usize>> {
    let mut matches = groups
        .iter()
        .enumerate()
        .filter(|(_, candidate)| *candidate == entry);
    let found = matches.next().map(|(index, _)| index);
    if matches.next().is_some() {
        return Err("managed hook registration is duplicated".into());
    }
    Ok(found)
}

fn related_command(hook: &Value, scope: &Scope, executable: &Path, client: Client) -> bool {
    let path = path_text(executable).unwrap_or_default();
    let adapter = path_text(
        &scope
            .home
            .join(".agents/skills/orchestrate-harnesses/scripts/policy-hook"),
    )
    .unwrap_or_default();
    let command_key = if client == Client::Codex {
        "codex"
    } else {
        "claude"
    };
    let native = command(scope, executable, command_key).unwrap_or_default();
    hook["hooks"].as_array().is_some_and(|handlers| {
        handlers.iter().any(|handler| {
            handler["command"].as_str().is_some_and(|value| {
                value == native
                    || value == path
                    || value.contains(&adapter)
                    || cfg!(windows) && legacy_windows_handler(value, &adapter, scope)
            })
        })
    })
}

fn plan_client(
    scope: &Scope,
    client: Client,
    current: &Value,
    prior: &[Hook],
    next: &[Hook],
    exe: &Path,
) -> Result<Value> {
    let mut root = current.clone();
    let value = root
        .as_object_mut()
        .unwrap()
        .entry("hooks")
        .or_insert_with(|| json!({}));
    let hooks = value
        .as_object_mut()
        .ok_or("invalid hook configuration object")?;
    let events: BTreeSet<&str> = prior
        .iter()
        .chain(next)
        .filter(|hook| hook.client == client)
        .map(|hook| hook.event.as_str())
        .collect();
    for event in events {
        let slot = hooks.entry(event).or_insert_with(|| json!([]));
        let list = slot
            .as_array_mut()
            .ok_or_else(|| format!("invalid hook list for {event}"))?;
        let before = list.clone();
        let mut owned = BTreeMap::new();
        for hook in prior
            .iter()
            .filter(|hook| hook.client == client && hook.event == event)
        {
            let index = locate(&before, &hook.entry)?.ok_or_else(|| format!("owned {client:?} {event} hook is missing or edited; restore it before continuing"))?;
            if owned.insert(index, hook).is_some() {
                return Err("duplicate hook ownership record".into());
            }
        }
        let mut result = Vec::new();
        let mut existing = Vec::new();
        for (index, item) in before.into_iter().enumerate() {
            if let Some(hook) = owned.get(&index) {
                if let Some(replacement) =
                    next.iter().find(|replacement| same_slot(hook, replacement))
                {
                    result.push(replacement.entry.clone());
                    existing.push(replacement);
                }
            } else {
                if !next.is_empty() && related_command(&item, scope, exe, client) {
                    return Err(format!(
                        "unowned AWB-like {client:?} {event} hook; reconcile it before installing"
                    ));
                }
                result.push(item);
            }
        }
        for entry in next
            .iter()
            .filter(|hook| hook.client == client && hook.event == event && !existing.contains(hook))
        {
            if result.contains(&entry.entry) {
                return Err(format!("unowned matching {client:?} {event} hook"));
            }
            result.push(entry.entry.clone());
        }
        *list = result;
    }
    Ok(root)
}

fn legacy_windows_handler(value: &str, adapter: &str, scope: &Scope) -> bool {
    let Some((prefix, encoded)) =
        value.split_once(" -NoLogo -NoProfile -NonInteractive -EncodedCommand ")
    else {
        return false;
    };
    if !prefix
        .to_ascii_lowercase()
        .ends_with(r"\system32\windowspowershell\v1.0\powershell.exe")
    {
        return false;
    }
    let Ok(bytes) = STANDARD.decode(encoded) else {
        return false;
    };
    if bytes.len() % 2 != 0 {
        return false;
    }
    let Ok(text) = String::from_utf16(
        &bytes
            .chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect::<Vec<_>>(),
    ) else {
        return false;
    };
    let workers = path_text(&scope.home.join(".local/state/agent-workbench/workers.json"))
        .unwrap_or_default();
    let quote = |word: &str| format!("'{}'", word.replace('\'', "''"));
    let suffix = format!(" {} '--host' 'codex' '--workers' {}; if ($?) {{ exit 0 }}; if ($LASTEXITCODE) {{ exit $LASTEXITCODE }}; exit 1", quote(&format!("{adapter}.mjs")), quote(&workers));
    text.strip_suffix(&suffix)
        .and_then(|cmd| cmd.strip_prefix("& '"))
        .and_then(|cmd| cmd.strip_suffix('\''))
        .is_some_and(|exe| Path::new(&exe.replace("''", "'")).is_absolute())
}

#[cfg(all(test, unix))]
pub(super) fn legacy_test_command(adapter: &Path, workers: &Path, codex: bool) -> String {
    let host = if codex { " --host codex" } else { "" };
    format!(
        "{}{host} --workers {}",
        shell_quote(adapter.to_str().unwrap()),
        shell_quote(workers.to_str().unwrap())
    )
}

fn legacy_handler(scope: &Scope, client: Client, entry: &Value) -> bool {
    let Some(handlers) = entry["hooks"]
        .as_array()
        .filter(|handlers| handlers.len() == 1)
    else {
        return false;
    };
    let handler = &handlers[0];
    let Some(command) = handler["command"].as_str() else {
        return false;
    };
    if handler["type"] != "command" {
        return false;
    }
    let adapter = path_text(
        &scope
            .home
            .join(".agents/skills/orchestrate-harnesses/scripts/policy-hook"),
    )
    .unwrap_or_default();
    let workers = path_text(&scope.home.join(".local/state/agent-workbench/workers.json"))
        .unwrap_or_default();
    match client {
        Client::Claude if cfg!(windows) => {
            Path::new(command).is_absolute()
                && handler["args"] == json!([format!("{adapter}.mjs"), "--workers", workers])
        }
        Client::Codex if cfg!(windows) => {
            handler["timeout"].is_u64() && legacy_windows_handler(command, &adapter, scope)
        }
        Client::Claude => {
            command
                == format!(
                    "{} --workers {}",
                    shell_quote(&adapter),
                    shell_quote(&workers)
                )
        }
        Client::Codex => {
            handler["timeout"].is_u64()
                && command
                    == format!(
                        "{} --host codex --workers {}",
                        shell_quote(&adapter),
                        shell_quote(&workers)
                    )
        }
    }
}

fn previous_hooks(scope: &Scope, legacy: &Value, expected: &[Hook]) -> Result<Vec<Hook>> {
    let mut hooks = Vec::new();
    for (client, key) in [
        (Client::Claude, "hooks"),
        (Client::Claude, "post_hooks"),
        (Client::Codex, "codex_hooks"),
    ] {
        let Some(saved) = legacy.get(key) else {
            continue;
        };
        for item in saved.as_array().ok_or("invalid v0.4.0 hook records")? {
            let mut entry = item.as_object().ok_or("invalid v0.4.0 hook entry")?.clone();
            let label = entry.remove("key");
            let explicit = entry.remove("event");
            let matcher = entry.get("matcher").and_then(Value::as_str);
            let event = if key == "post_hooks"
                || label
                    .as_ref()
                    .and_then(Value::as_str)
                    .is_some_and(|key| key.starts_with("PostToolUse:"))
            {
                "PostToolUse"
            } else if explicit.as_ref().and_then(Value::as_str) == Some("UserPromptSubmit")
                || label.as_ref().and_then(Value::as_str) == Some("UserPromptSubmit")
            {
                "UserPromptSubmit"
            } else if matcher.is_some() {
                "PreToolUse"
            } else {
                "Stop"
            };
            let hook = Hook {
                client,
                event: event.into(),
                entry: Value::Object(entry),
            };
            let obsolete = match (client, event, hook.entry["matcher"].as_str()) {
                (
                    Client::Claude,
                    "PreToolUse",
                    Some(
                        "Agent|Task"
                        | "Bash"
                        | "mcp__t3-code__delegate_task"
                        | "mcp__t3-code__t3_thread_send",
                    ),
                ) => true,
                (Client::Claude, "PostToolUse", Some("mcp__t3[-_]code__preview_open")) => true,
                (Client::Codex, "PreToolUse", Some("Read|Grep|Glob" | CODEX_COMBINED)) => true,
                _ => false,
            };
            if !legacy_handler(scope, client, &hook.entry)
                || !obsolete && !expected.iter().any(|other| same_slot(&hook, other))
            {
                return Err(format!("unsupported v0.4.0 {client:?} hook ownership; leave its existing protection in place"));
            }
            hooks.push(hook);
        }
    }
    Ok(hooks)
}

fn event_label(event: &str) -> &str {
    match event {
        "PreToolUse" => "pre_tool_use",
        "PostToolUse" => "post_tool_use",
        "Stop" => "stop",
        "UserPromptSubmit" => "user_prompt_submit",
        _ => unreachable!("only registered Codex policy events have managed trust"),
    }
}

fn codex_hash(event: &str, matcher: Option<&str>, handler: &Value) -> Result<String> {
    let command = handler["command"]
        .as_str()
        .ok_or("invalid managed Codex command")?;
    let timeout = handler["timeout"].as_u64().unwrap_or(600).max(1);
    let async_ = handler["async"].as_bool().unwrap_or(false);
    let payload = json!({"async":async_,"command":command,"timeout":timeout,"type":"command"});
    let mut identity = json!({"event_name":event_label(event),"hooks":[payload]});
    if let Some(matcher) = matcher.filter(|_| !matches!(event, "Stop" | "UserPromptSubmit")) {
        identity["matcher"] = json!(matcher);
    }
    let bytes = serde_json::to_vec(&identity).map_err(|e| e.to_string())?;
    Ok(format!("sha256:{}", hash(&bytes)))
}

struct TrustItem {
    key: String,
    hash: String,
    label: String,
}

fn trust_items(scope: &Scope, root: &Value, hooks: &[Hook]) -> Result<Vec<TrustItem>> {
    let file = path_text(&scope.home.join(CODEX))?;
    let mut items = Vec::new();
    for hook in hooks.iter().filter(|hook| hook.client == Client::Codex) {
        let index = locate(groups(root, &hook.event), &hook.entry)?
            .ok_or_else(|| format!("managed Codex {} hook is missing or edited", hook.event))?;
        let matcher = hook.entry["matcher"].as_str();
        items.push(TrustItem {
            key: format!("{file}:{}:{index}:0", event_label(&hook.event)),
            hash: codex_hash(&hook.event, matcher, &hook.entry["hooks"][0])?,
            label: matcher.unwrap_or(&hook.event).into(),
        });
    }
    Ok(items)
}

fn parse_toml(text: &str) -> Result<DocumentMut> {
    text.strip_prefix('\u{feff}')
        .unwrap_or(text)
        .parse()
        .map_err(|_| "invalid Codex config.toml".into())
}

fn trust_table(doc: &DocumentMut) -> Result<Option<&dyn TableLike>> {
    let Some(hooks) = doc.get("hooks") else {
        return Ok(None);
    };
    let hooks = hooks
        .as_table_like()
        .ok_or("invalid Codex hooks.state configuration")?;
    let Some(state) = hooks.get("state") else {
        return Ok(None);
    };
    let state = state
        .as_table_like()
        .ok_or("invalid Codex hooks.state configuration")?;
    for (_, entry) in state.iter() {
        let entry = entry
            .as_table_like()
            .ok_or("invalid Codex hooks.state entry")?;
        if entry
            .get("enabled")
            .is_some_and(|item| item.as_bool().is_none())
            || ["trusted_hash", "trusted_content_hash"]
                .iter()
                .any(|field| entry.get(field).is_some_and(|item| item.as_str().is_none()))
        {
            return Err("invalid Codex hooks.state entry".into());
        }
    }
    Ok(Some(state))
}

fn verify_codex_enabled(doc: &DocumentMut) -> Result<()> {
    for key in ["codex_hooks", "hooks"] {
        if doc
            .get("features")
            .and_then(Item::as_table_like)
            .and_then(|features| features.get(key))
            .and_then(Item::as_bool)
            == Some(false)
        {
            return Err("Codex hooks are explicitly disabled in config.toml".into());
        }
    }
    Ok(())
}

fn state_for(table: Option<&dyn TableLike>, item: &TrustItem) -> &'static str {
    let Some(table) = table else {
        return "untrusted";
    };
    if table
        .iter()
        .any(|(key, _)| key != item.key && key.trim() == item.key)
    {
        return "modified";
    }
    let Some(entry) = table.get(&item.key).and_then(Item::as_table_like) else {
        return "untrusted";
    };
    if entry.get("enabled").and_then(Item::as_bool) == Some(false) {
        return "disabled";
    }
    if entry.get("trusted_hash").and_then(Item::as_str) == Some(item.hash.as_str()) {
        "trusted"
    } else {
        "modified"
    }
}

fn trust_chunk(key: &str, hash: &str) -> String {
    // JSON and TOML share the string escapes used in our Unicode file names.
    format!(
        "[hooks.state.{}]\ntrusted_hash = {}\n",
        json!(key),
        json!(hash)
    )
}

fn valid_chunk(record: &Trust) -> bool {
    record.text.trim_start_matches('\n') == trust_chunk(&record.key, &record.hash)
}

fn removable(text: &str, record: &Trust) -> Result<Option<std::ops::Range<usize>>> {
    if !valid_chunk(record) {
        return Err("invalid exact Codex trust ownership record".into());
    }
    let doc = parse_toml(text)?;
    let table = trust_table(&doc)?;
    let Some(entry) = table
        .and_then(|table| table.get(&record.key))
        .and_then(Item::as_table_like)
    else {
        return Ok(None);
    };
    if entry.len() != 1
        || entry.get("trusted_hash").and_then(Item::as_str) != Some(record.hash.as_str())
    {
        return Ok(None);
    }
    let matched = if text.ends_with(record.text.trim_end_matches('\n')) {
        record.text.trim_end_matches('\n')
    } else {
        &record.text
    };
    let mut matches = text.match_indices(matched);
    let Some((start, _)) = matches.next() else {
        return Ok(None);
    };
    if matches.next().is_some() {
        return Err("ambiguous owned Codex trust declaration".into());
    }
    let range = start..start + matched.len();
    let mut probe = text.to_owned();
    probe.replace_range(range.clone(), "");
    let probe = parse_toml(&probe)?;
    let updated = trust_table(&probe)?;
    if updated.is_some_and(|table| table.get(&record.key).is_some())
        || updated.map_or(0, |table| table.len()) + 1 != table.unwrap().len()
    {
        return Err("could not verify exact Codex trust removal".into());
    }
    Ok(Some(range))
}

pub(super) fn legacy_trust(value: &Value) -> Result<Vec<Trust>> {
    let Some(entries) = value.get("codex_trust") else {
        return Ok(Vec::new());
    };
    serde_json::from_value(entries.clone()).map_err(|_| "invalid v0.4.0 Codex trust records".into())
}

/// Supplement the temporary ownership document for an authorized legacy upgrade.
#[cfg(target_os = "linux")]
pub(super) fn reconcile_legacy_trust(
    scope: &Scope,
    legacy: &mut Value,
) -> Result<Vec<(String, String)>> {
    let expected = desired(scope, &scope.home.join(BINARY))?;
    let old = previous_hooks(scope, legacy, &expected)?;
    // Only the registration shapes written by the legacy installer qualify.
    if let Some(saved) = legacy["codex_hooks"].as_array() {
        for entry in saved {
            let valid_group = match entry.as_object().map(Map::len) {
                Some(1) => entry.get("hooks").is_some(),
                Some(2) => entry["matcher"].is_string() || entry["event"] == "UserPromptSubmit",
                _ => false,
            };
            let handler = &entry["hooks"][0];
            if !valid_group || handler.as_object().map(Map::len) != Some(3) {
                return Err("unsupported v0.4.0 Codex hook ownership format".into());
            }
        }
    }

    let current = document(&scope.snapshot(CODEX)?, CODEX)?;
    validate_codex(&current)?;
    let items = trust_items(scope, &current, &old)?;
    let mut owned = BTreeMap::new();
    for item in &items {
        if owned
            .insert(item.key.as_str(), item.hash.as_str())
            .is_some()
        {
            return Err("duplicate v0.4.0 Codex hook ownership".into());
        }
    }
    let mut receipts = legacy_trust(legacy)?;
    for receipt in &receipts {
        if owned.remove(receipt.key.as_str()) != Some(receipt.hash.as_str())
            || !valid_chunk(receipt)
        {
            return Err("invalid v0.4.0 Codex trust ownership".into());
        }
    }

    let bytes = scope.snapshot(CODEX_TOML)?.bytes()?.unwrap_or_default();
    let text = std::str::from_utf8(&bytes).map_err(|_| "Codex config.toml must be UTF-8")?;
    let doc = parse_toml(text)?;
    verify_codex_enabled(&doc)?;
    let table = trust_table(&doc)?;
    let mut added = Vec::new();
    for item in &items {
        if !owned.contains_key(item.key.as_str()) || state_for(table, item) != "trusted" {
            continue;
        }
        let record = Trust {
            text: trust_chunk(&item.key, &item.hash),
            key: item.key.clone(),
            hash: item.hash.clone(),
        };
        if removable(text, &record)?
            .is_some_and(|range| range.start == 0 || text[..range.start].ends_with('\n'))
        {
            added.push((record.key.clone(), record.hash.clone()));
            receipts.push(record);
        }
    }
    if !added.is_empty() {
        legacy["codex_trust"] = serde_json::to_value(receipts).map_err(|e| e.to_string())?;
    }
    Ok(added)
}

fn protect_foreign_positions(
    scope: &Scope,
    text: &str,
    before: &Value,
    after: &Value,
    old: &[Hook],
) -> Result<()> {
    let file = path_text(&scope.home.join(CODEX))?;
    let doc = parse_toml(text)?;
    let Some(table) = trust_table(&doc)? else {
        return Ok(());
    };
    for event in ["PreToolUse", "Stop", "UserPromptSubmit"] {
        let next = groups(after, event);
        for (index, entry) in groups(before, event).iter().enumerate() {
            if next.get(index) == Some(entry)
                || (next.get(index).is_none()
                    && old.iter().any(|hook| {
                        hook.client == Client::Codex && hook.event == event && hook.entry == *entry
                    }))
            {
                continue;
            }
            let prefix = format!("{file}:{}:{index}:", event_label(event));
            if table.iter().any(|(key, _)| key.trim().starts_with(&prefix)) {
                return Err(format!("changing {event} would invalidate an independently managed Codex hook trust entry; reconcile that registration first"));
            }
        }
    }
    Ok(())
}

struct TrustPlan<'a> {
    before_hooks: &'a Value,
    old_hooks: &'a [Hook],
    after_hooks: &'a Value,
    prior: &'a [Trust],
    desired: &'a [TrustItem],
    apply: bool,
    remove_if_empty: bool,
    context: Option<(
        &'a mut context::Ownership,
        &'a context::Values,
        context::Action,
    )>,
}

fn plan_trust(scope: &Scope, plan: TrustPlan<'_>, changes: &mut Vec<Change>) -> Result<Vec<Trust>> {
    let before = scope.snapshot(CODEX_TOML)?;
    let bytes = before.bytes()?.unwrap_or_default();
    let original = String::from_utf8(bytes).map_err(|_| "Codex config.toml must be UTF-8")?;
    let mut text = original.clone();
    let doc = parse_toml(&text)?;
    trust_table(&doc)?;
    if !plan.desired.is_empty() {
        verify_codex_enabled(&doc)?;
    }
    let mut retained = Vec::new();
    for record in plan.prior.iter().rev() {
        if plan
            .desired
            .iter()
            .any(|item| item.key == record.key && item.hash == record.hash)
        {
            retained.push(record.clone());
        } else if let Some(range) = removable(&text, record)? {
            text.replace_range(range, "");
        }
    }
    retained.reverse();
    protect_foreign_positions(
        scope,
        &text,
        plan.before_hooks,
        plan.after_hooks,
        plan.old_hooks,
    )?;
    if let Some((ownership, desired, action)) = plan.context {
        text = ownership.codex(&text, desired, action)?;
    }
    if plan.apply {
        let doc = parse_toml(&text)?;
        let table = trust_table(&doc)?;
        for item in plan.desired {
            match state_for(table, item) {
                "trusted" => continue,
                "untrusted" => {}
                _ => {
                    return Err(format!(
                        "conflicting or disabled Codex trust for {}; existing config retained",
                        item.label
                    ))
                }
            }
            let separator = if text.is_empty() {
                ""
            } else if text.ends_with('\n') {
                "\n"
            } else {
                "\n\n"
            };
            let chunk = format!("{separator}{}", trust_chunk(&item.key, &item.hash));
            text.push_str(&chunk);
            retained.push(Trust {
                key: item.key.clone(),
                hash: item.hash.clone(),
                text: chunk,
            });
        }
        let doc = parse_toml(&text)
            .map_err(|_| "cannot safely append managed trust to this Codex config.toml layout")?;
        let table = trust_table(&doc)?;
        if plan
            .desired
            .iter()
            .any(|item| state_for(table, item) != "trusted")
        {
            return Err("could not verify published Codex trust".into());
        }
    }
    if text != original {
        let after = if plan.remove_if_empty && text.is_empty() {
            Snapshot::Missing
        } else {
            Snapshot::file(text.as_bytes(), before.file_mode(0o600))
        };
        changes.push(Change {
            target: CODEX_TOML.into(),
            before,
            after,
        });
    }
    Ok(retained)
}

fn plan_workspace(
    scope: &Scope,
    state: &mut State,
    options: &Options,
    uninstall: bool,
    migrate: bool,
    changes: &mut Vec<Change>,
) -> Result<()> {
    let select_agy = options.antigravity && scope.workspace.is_some();
    let select_copilot = options.copilot;
    if !(select_agy || select_copilot) {
        return Ok(());
    }
    let workspace = scope
        .workspace
        .as_ref()
        .ok_or("workspace registrations require --workspace")?;
    let migrated = select_agy && state.antigravity_workspaces.contains(workspace);
    if migrated {
        if select_copilot
            && state
                .workspace
                .as_ref()
                .is_some_and(|prior| prior != workspace)
        {
            return Err("another workspace owns this installation's Copilot registration".into());
        }
        workspace::plan_selected(scope, state, uninstall, changes)?;
        if !select_copilot {
            return Ok(());
        }
    }
    let select_agy = select_agy && !migrated;
    if state
        .workspace
        .as_ref()
        .is_some_and(|prior| prior != workspace)
    {
        return Err(
            "another workspace owns this installation's registrations; remove them there first"
                .into(),
        );
    }
    if select_agy {
        let before = scope.snapshot(ANTIGRAVITY)?;
        let mut root = document(&before, ANTIGRAVITY)?;
        let map = root.as_object_mut().unwrap();
        let owned = state.antigravity.as_ref();
        let current = map.get("agent-workbench");
        if (current.is_some() || migrate) && owned != current {
            return Err(
                "Antigravity workspace AWB hook is unowned or edited; retained hooks.json".into(),
            );
        }
        if uninstall {
            if owned.is_some() {
                map.remove("agent-workbench");
            }
            state.antigravity = None;
        } else {
            let group = desired_antigravity(scope, &state.executable)?;
            map.insert("agent-workbench".into(), group.clone());
            state.antigravity = Some(group);
        }
        if root != document(&before, ANTIGRAVITY)? {
            let after = if uninstall
                && root.as_object().is_some_and(Map::is_empty)
                && state.created_registrations.contains(ANTIGRAVITY)
            {
                Snapshot::Missing
            } else {
                Snapshot::file(&json_bytes(&root)?, before.file_mode(0o600))
            };
            if before == Snapshot::Missing {
                state.created_registrations.insert(ANTIGRAVITY.into());
            }
            changes.push(Change {
                target: ANTIGRAVITY.into(),
                before,
                after,
            });
        }
        if uninstall {
            state.created_registrations.remove(ANTIGRAVITY);
        }
    }
    if select_copilot {
        let before = scope.snapshot(COPILOT)?;
        if before != Snapshot::Missing
            && Some(&document(&before, COPILOT)?) != state.copilot.as_ref()
        {
            return Err("Copilot AWB configuration is unowned or edited; retained file".into());
        }
        let after = if uninstall {
            state.copilot = None;
            Snapshot::Missing
        } else {
            let config = desired_copilot(scope, &state.executable)?;
            let after = if before != Snapshot::Missing && document(&before, COPILOT)? == config {
                before.clone()
            } else {
                Snapshot::file(&json_bytes(&config)?, before.file_mode(0o600))
            };
            state.copilot = Some(config);
            after
        };
        changes.push(Change {
            target: COPILOT.into(),
            before,
            after,
        });
    }
    state.workspace =
        (state.antigravity.is_some() || state.copilot.is_some()).then(|| workspace.clone());
    Ok(())
}

pub(super) fn plan(
    scope: &Scope,
    state: &mut State,
    legacy: Option<&Value>,
    options: &Options,
    action: &str,
    changes: &mut Vec<Change>,
) -> Result<()> {
    plan_registration(scope, state, legacy, options, action, None, changes, false)
}

pub(super) fn plan_install(
    scope: &Scope,
    state: &mut State,
    legacy: Option<&Value>,
    options: &Options,
    operator: bool,
    changes: &mut Vec<Change>,
) -> Result<()> {
    let desired = context::Values::staged(changes)?;
    plan_registration(
        scope,
        state,
        legacy,
        options,
        "install",
        Some(&desired),
        changes,
        operator,
    )
}

fn plan_registration(
    scope: &Scope,
    state: &mut State,
    legacy: Option<&Value>,
    options: &Options,
    action: &str,
    desired_context: Option<&context::Values>,
    changes: &mut Vec<Change>,
    operator: bool,
) -> Result<()> {
    let legacy_workspace = if legacy.is_some() && !operator {
        workspace::selected_legacy(scope, options)?
    } else {
        None
    };
    if action == "workspace-uninstall" {
        return plan_workspace(scope, state, options, true, false, changes);
    }
    if action == "uninstall"
        && (state.workspace.is_some() || !state.antigravity_workspaces.is_empty())
    {
        return Err("remove the workspace hook registrations with uninstall --workspace before uninstalling the runtime".into());
    }
    let uninstall = action == "uninstall";
    let trust_only = action == "trust";
    if !operator && !uninstall && !trust_only && has_v060_matchers(state) {
        if !state.antigravity_workspaces.is_empty() {
            return Err("updating registered Antigravity workspaces requires awb upgrade".into());
        }
        if state.antigravity.is_some()
            && (!options.antigravity || scope.workspace.as_ref() != state.workspace.as_ref())
        {
            return Err(
                "updating the Antigravity hook requires --antigravity --workspace for its registered workspace"
                    .into(),
            );
        }
    }
    let context_action = if uninstall {
        context::Action::Uninstall
    } else if let Some(value) = legacy {
        state.context = context::Ownership::legacy(value)?;
        context::Action::Migrate
    } else {
        context::Action::Install
    };
    let empty_context = context::Values::default();
    let desired_context = if uninstall {
        Some(&empty_context)
    } else {
        desired_context
    };
    let desired = if uninstall {
        Vec::new()
    } else if trust_only {
        state.hooks.clone()
    } else {
        desired(scope, &state.executable)?
    };
    let old = match legacy {
        Some(value) => previous_hooks(scope, value, &desired)?,
        None => state.hooks.clone(),
    };
    let prior_trust = match legacy {
        Some(value) => legacy_trust(value)?,
        None => state.trust.clone(),
    };

    for (client, target) in [(Client::Claude, CLAUDE), (Client::Codex, CODEX)] {
        let before = scope.snapshot(target)?;
        let current = document(&before, target)?;
        if client == Client::Codex {
            validate_codex(&current)?;
        } else if trust_only {
            continue;
        }
        if client == Client::Claude && !uninstall && current["disableAllHooks"] == true {
            return Err("Claude hooks are explicitly disabled in settings.json".into());
        }
        let mut next = if trust_only {
            current.clone()
        } else {
            plan_client(scope, client, &current, &old, &desired, &state.executable)?
        };
        if client == Client::Claude {
            if let Some(desired) = desired_context {
                state.context.claude(&mut next, desired, context_action)?;
            }
        }
        if client == Client::Codex {
            let items = trust_items(scope, &next, &desired)?;
            if legacy.is_some() {
                let existing = trust_items(scope, &current, &old)?;
                if prior_trust.iter().any(|record| {
                    !existing
                        .iter()
                        .any(|item| item.key == record.key && item.hash == record.hash)
                }) {
                    return Err("legacy trust ownership differs from the installed Codex hooks; restore the original registration positions".into());
                }
            }
            if !uninstall && scope.snapshot(CODEX_TOML)? == Snapshot::Missing {
                state.created_registrations.insert(CODEX_TOML.into());
            }
            state.trust = plan_trust(
                scope,
                TrustPlan {
                    before_hooks: &current,
                    old_hooks: &old,
                    after_hooks: &next,
                    prior: &prior_trust,
                    desired: &items,
                    apply: options.trust || !uninstall,
                    remove_if_empty: uninstall && state.created_registrations.contains(CODEX_TOML),
                    context: desired_context
                        .map(|desired| (&mut state.context, desired, context_action)),
                },
                changes,
            )?;
        }
        if current != next {
            let empty = next.as_object().is_some_and(|root| root.len() == 1)
                && next["hooks"].as_object().is_some_and(|hooks| {
                    hooks
                        .values()
                        .all(|list| list.as_array().is_some_and(Vec::is_empty))
                });
            let after = if uninstall && empty && state.created_registrations.contains(target) {
                Snapshot::Missing
            } else {
                Snapshot::file(&json_bytes(&next)?, before.file_mode(0o600))
            };
            if before == Snapshot::Missing {
                state.created_registrations.insert(target.into());
            }
            changes.push(Change {
                target: target.into(),
                before,
                after,
            });
        }
    }
    state.hooks = desired;
    if !uninstall && !trust_only {
        let migrate = legacy_workspace.is_some();
        if let Some((group, before)) = legacy_workspace {
            state.antigravity = Some(group);
            state.workspace = scope.workspace.clone();
            changes.push(Change {
                target: LEGACY_ANTIGRAVITY_OWNER.into(),
                before,
                after: Snapshot::Missing,
            });
        }
        plan_workspace(scope, state, options, false, migrate, changes)?;
    }
    Ok(())
}

pub(super) fn verify_codex(scope: &Scope, state: &State) -> Result<BTreeMap<String, String>> {
    let codex = document(&scope.snapshot(CODEX)?, CODEX)?;
    validate_codex(&codex)?;
    let bytes = scope.snapshot(CODEX_TOML)?.bytes()?.unwrap_or_default();
    let text = std::str::from_utf8(&bytes).map_err(|_| "Codex config.toml must be UTF-8")?;
    let doc = parse_toml(text)?;
    verify_codex_enabled(&doc)?;
    let table = trust_table(&doc)?;
    Ok(trust_items(scope, &codex, &state.hooks)?
        .iter()
        .map(|item| (item.label.clone(), state_for(table, item).to_owned()))
        .collect())
}

pub(super) fn verify(
    scope: &Scope,
    state: &State,
) -> Result<(BTreeMap<String, String>, BTreeSet<&'static str>)> {
    let trust = verify_codex(scope, state)?;
    let claude = document(&scope.snapshot(CLAUDE)?, CLAUDE)?;
    if claude["disableAllHooks"] == true {
        return Err("Claude hooks are explicitly disabled in settings.json".into());
    }
    for hook in state
        .hooks
        .iter()
        .filter(|hook| hook.client == Client::Claude)
    {
        if locate(groups(&claude, &hook.event), &hook.entry)?.is_none() {
            return Err(format!(
                "managed Claude {} hook is missing or edited",
                hook.event
            ));
        }
    }
    let mut harnesses = BTreeSet::from(["claude", "codex"]);
    let workspace = Scope {
        home: scope.home.clone(),
        workspace: state.workspace.clone(),
    };
    if let Some(group) = &state.antigravity {
        if document(&workspace.snapshot(ANTIGRAVITY)?, ANTIGRAVITY)?["agent-workbench"] != *group {
            return Err("Antigravity workspace registration is missing or edited".into());
        }
        harnesses.insert("antigravity");
    }
    if !state.antigravity_workspaces.is_empty() {
        workspace::verify(scope, state)?;
        harnesses.insert("antigravity");
    }
    if let Some(config) = &state.copilot {
        if document(&workspace.snapshot(COPILOT)?, COPILOT)? != *config {
            return Err("Copilot workspace registration is missing or edited".into());
        }
        harnesses.insert("copilot");
    }
    Ok((trust, harnesses))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_delivery_matchers_are_scoped_to_pre_tool_use() {
        let directory = tempfile::tempdir().unwrap();
        let scope = Scope {
            home: canonical_dir(directory.path()).unwrap(),
            workspace: None,
        };
        let executable = scope.home.join(BINARY);
        let hooks = desired(&scope, &executable).unwrap();
        let codex_delivery: Vec<_> = hooks
            .iter()
            .filter(|hook| hook.client == Client::Codex)
            .filter_map(|hook| {
                let matcher = hook.entry["matcher"].as_str()?;
                (matcher.contains("thread_send") || matcher.contains("queue"))
                    .then_some((hook.event.as_str(), matcher))
            })
            .collect();
        assert_eq!(
            codex_delivery,
            [
                (
                    "PreToolUse",
                    "^mcp__t3_code__t3_(thread_send(?:_attachments)?|queue)$",
                ),
                (
                    "PreToolUse",
                    "^mcp__t3_code_direct__t3_(thread_send(?:_attachments)?|queue)$",
                ),
            ]
        );
        assert!(hooks.iter().any(|hook| hook.client == Client::Claude
            && hook.event == "PreToolUse"
            && hook.entry["matcher"] == ".*"));
        assert!(hooks.iter().any(|hook| hook.client == Client::Claude
            && hook.event == "PostToolUse"
            && hook.entry["matcher"] == "^mcp__t3[-_]code(?:_direct)?__t3_thread_send$"));

        let antigravity = desired_antigravity(&scope, &executable).unwrap();
        let groups = antigravity["PreToolUse"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        let expected = ANTIGRAVITY_MATCHER_V060
            .replace("list|read|send|launch", "list|read|launch")
            .replace(
                "|t3_thread_send|",
                "|(?:mcp_t3-code_)?t3_(thread_send(?:_attachments)?|queue)|",
            );
        assert_eq!(groups[0]["matcher"], json!(expected));
    }

    #[test]
    fn setup_replaces_exact_v060_registrations_and_rehashes_only_changed_codex_slots() {
        let directory = tempfile::tempdir().unwrap();
        let home = canonical_dir(directory.path()).unwrap();
        let workspace = home.join("project");
        fs::create_dir(&workspace).unwrap();
        let scope = Scope {
            home,
            workspace: Some(workspace.clone()),
        };
        let executable = scope.home.join(BINARY);
        let mut hooks = desired(&scope, &executable).unwrap();
        use_v060_matchers(&mut hooks);
        let antigravity = antigravity_group(&scope, &executable, ANTIGRAVITY_MATCHER_V060).unwrap();
        let mut state = State {
            release: "0.6.0".into(),
            executable,
            hooks,
            workspace: Some(workspace.clone()),
            antigravity: Some(antigravity.clone()),
            ..Default::default()
        };
        let options = Options {
            antigravity: true,
            workspace: Some(workspace),
            ..Default::default()
        };
        let write = |target, value: &Value| {
            publish(
                &scope.path(target).unwrap(),
                &Snapshot::file(&json_bytes(value).unwrap(), 0o600),
            )
            .unwrap();
        };
        let foreign = entry(
            Some("^Foreign$"),
            &json!({"type":"command","command":"foreign"}),
        );
        let registrations = |client| {
            plan_client(
                &scope,
                client,
                &json!({}),
                &[],
                &state.hooks,
                &state.executable,
            )
            .unwrap()
        };
        let mut codex = registrations(Client::Codex);
        let pretool = codex["hooks"]["PreToolUse"].as_array_mut().unwrap();
        pretool.insert(4, foreign.clone());
        let claude = registrations(Client::Claude);
        let workspace_doc = json!({"agent-workbench":antigravity,"foreign":{"enabled":false}});
        write(CLAUDE, &claude);
        write(CODEX, &codex);
        write(ANTIGRAVITY, &workspace_doc);

        let foreign_key = format!(
            "{}:pre_tool_use:4:0",
            path_text(&scope.home.join(CODEX)).unwrap()
        );
        let foreign_hash =
            codex_hash("PreToolUse", Some("^Foreign$"), &foreign["hooks"][0]).unwrap();
        let foreign_trust = trust_chunk(&foreign_key, &foreign_hash);
        publish(
            &scope.path(CODEX_TOML).unwrap(),
            &Snapshot::file(foreign_trust.as_bytes(), 0o600),
        )
        .unwrap();
        let mut changes = Vec::new();
        plan(&scope, &mut state, None, &options, "trust", &mut changes).unwrap();
        transact(&scope, changes).unwrap();
        validate_state(&scope, &state).unwrap();
        let old_trust = state.trust.clone();

        let mut drifted_state = state.clone();
        drifted_state
            .hooks
            .iter_mut()
            .find(|hook| hook.entry["matcher"] == CODEX_SEND_V060)
            .unwrap()
            .entry["matcher"] = json!(CODEX_DELIVERY);
        assert!(validate_state(&scope, &drifted_state).is_err());

        let setup_error = || {
            plan(
                &scope,
                &mut state.clone(),
                None,
                &options,
                "install",
                &mut Vec::new(),
            )
            .unwrap_err()
        };
        let mut edited = codex.clone();
        edited["hooks"]["PreToolUse"][3]["hooks"][0]["timeout"] = json!(31);
        write(CODEX, &edited);
        assert!(setup_error().contains("missing or edited"));

        let mut unowned = codex.clone();
        let mut delivery = codex["hooks"]["PreToolUse"][3].clone();
        delivery["matcher"] = json!(CODEX_DELIVERY);
        unowned["hooks"]["PreToolUse"]
            .as_array_mut()
            .unwrap()
            .push(delivery);
        write(CODEX, &unowned);
        assert!(setup_error().contains("unowned AWB-like"));
        write(CODEX, &codex);

        let mut edited = workspace_doc.clone();
        edited["agent-workbench"]["PreToolUse"][0]["matcher"] = json!(ANTIGRAVITY_MATCHER);
        write(ANTIGRAVITY, &edited);
        assert!(setup_error().contains("unowned or edited"));
        write(ANTIGRAVITY, &workspace_doc);

        let mut changes = Vec::new();
        plan(&scope, &mut state, None, &options, "install", &mut changes).unwrap();
        transact(&scope, changes).unwrap();
        validate_state(&scope, &state).unwrap();
        let (trust, _) = verify(&scope, &state).unwrap();
        assert!(trust.values().all(|status| status == "trusted"));
        assert_eq!(state.trust.len(), old_trust.len());
        assert_eq!(
            old_trust
                .iter()
                .filter(|old| !state.trust.contains(old))
                .count(),
            2
        );
        let after = document(&scope.snapshot(CODEX).unwrap(), CODEX).unwrap();
        assert_eq!(after["hooks"]["PreToolUse"][3]["matcher"], CODEX_DELIVERY);
        assert_eq!(after["hooks"]["PreToolUse"][4], foreign);
        assert_eq!(
            after["hooks"]["PreToolUse"][17]["matcher"],
            CODEX_DIRECT_DELIVERY
        );
        let after = document(&scope.snapshot(ANTIGRAVITY).unwrap(), ANTIGRAVITY).unwrap();
        assert_eq!(
            after["agent-workbench"],
            desired_antigravity(&scope, &state.executable).unwrap()
        );
        assert_eq!(after["foreign"], workspace_doc["foreign"]);
        let config = scope
            .snapshot(CODEX_TOML)
            .unwrap()
            .bytes()
            .unwrap()
            .unwrap();
        assert!(String::from_utf8(config)
            .unwrap()
            .starts_with(&foreign_trust));
    }

    #[test]
    fn native_codex_hashes_match_the_published_fixtures() {
        let handler = json!({"type":"command","command":"python3 -I -S ${PLUGIN_ROOT}/hooks/pre_tool_use_hook.py"});
        assert_eq!(
            codex_hash("PreToolUse", Some("^Bash$"), &handler).unwrap(),
            "sha256:c9ee1aca1b5d8c72b99df6571c87d61350b09f7f4594ae30e7250a2027e9d76b"
        );
        assert_eq!(
            codex_hash("PostToolUse", Some("^Bash$"), &handler).unwrap(),
            "sha256:9eef43ad6f26b1f9b94f318a50445f8bb62c363da08152a2966b73d308bf42ba"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn operator_replaces_only_the_expected_v060_workspace_group() {
        let directory = tempfile::tempdir().unwrap();
        let home = canonical_dir(directory.path()).unwrap();
        let root = home.join("project");
        let hook_path = root.join(".agents/hooks.json");
        let scope = Scope {
            home,
            workspace: None,
        };
        let executable = scope.home.join(BINARY);
        let mut state = State {
            executable: executable.clone(),
            hooks: desired(&scope, &executable).unwrap(),
            antigravity_workspaces: BTreeSet::from([root.clone()]),
            ..Default::default()
        };
        use_v060_matchers(&mut state.hooks);
        let previous = antigravity_group(&scope, &executable, ANTIGRAVITY_MATCHER_V060).unwrap();
        let next = desired_antigravity(&scope, &executable).unwrap();
        let snapshot = |group: &Value| {
            let root = json!({"agent-workbench":group,"foreign":{"enabled":false}});
            Snapshot::file(&json_bytes(&root).unwrap(), 0o600)
        };
        publish(&hook_path, &snapshot(&next)).unwrap();
        assert!(
            workspace::plan_operator(&scope, &mut state, &executable, None, &mut Vec::new())
                .unwrap_err()
                .contains("missing or edited")
        );

        let before = snapshot(&previous);
        publish(&hook_path, &before).unwrap();
        workspace::verify(&scope, &state).unwrap();
        let mut changes = Vec::new();
        let targets = workspace::plan_operator(&scope, &mut state, &executable, None, &mut changes)
            .unwrap()
            .unwrap();
        assert_eq!(targets.roots, BTreeSet::from([root]));
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].target, "project/.agents/hooks.json");
        assert_eq!(changes[0].before, before);
        assert_eq!(changes[0].after, snapshot(&next));
    }

    #[test]
    fn foreign_numeric_tokens_survive_serialization() {
        let root = checked_json(
            br#"{"limit":9007199254740993,"large":123456789012345678901234567890,"real":1e40}"#,
            "fixture",
        )
        .unwrap();
        let output = serde_json::to_string(&root).unwrap();
        assert!(output.contains("9007199254740993"));
        assert!(output.contains("123456789012345678901234567890"));
        assert!(output.contains("1e+40") || output.contains("1e40"));
    }

    #[test]
    fn duplicate_json_is_rejected_even_under_foreign_keys() {
        assert!(checked_json(br#"{"hooks":{"PreToolUse":[],"PreToolUse":[]}}"#, "hooks").is_err());
    }

    #[cfg(target_os = "linux")]
    mod legacy_reconciliation {
        use super::*;

        struct Fixture {
            _directory: tempfile::TempDir,
            scope: Scope,
            legacy: Value,
            installed: Value,
            chunks: [String; 3],
            pairs: [(String, String); 3],
        }

        impl Fixture {
            fn new() -> Self {
                let directory = tempfile::tempdir().unwrap();
                let scope = Scope {
                    home: canonical_dir(directory.path()).unwrap(),
                    workspace: None,
                };
                let command = legacy_test_command(
                    &scope
                        .home
                        .join(".agents/skills/orchestrate-harnesses/scripts/policy-hook"),
                    &scope.home.join(".local/state/agent-workbench/workers.json"),
                    true,
                );
                let handler = json!({"type":"command","command":command,"timeout":30});
                let matchers = [CODEX_COMBINED, "Bash", "^apply_patch$"];
                let [combined, bash, foreign] =
                    matchers.map(|matcher| entry(Some(matcher), &handler));
                let installed = json!({"hooks":{"PreToolUse":[combined,bash,foreign]}});
                let legacy = json!({"codex_hooks":[combined,bash],"fixture":"untouched"});
                let file = path_text(&scope.home.join(CODEX)).unwrap();
                let pairs = std::array::from_fn(|index| {
                    (
                        format!("{file}:pre_tool_use:{index}:0"),
                        codex_hash("PreToolUse", Some(matchers[index]), &handler).unwrap(),
                    )
                });
                let chunks =
                    std::array::from_fn(|index| trust_chunk(&pairs[index].0, &pairs[index].1));
                let fixture = Self {
                    _directory: directory,
                    scope,
                    legacy,
                    installed,
                    chunks,
                    pairs,
                };
                fixture.write(CODEX, &json_bytes(&fixture.installed).unwrap());
                fixture.write(LEGACY, &json_bytes(&fixture.legacy).unwrap());
                fixture
            }

            fn write(&self, target: &str, bytes: &[u8]) {
                publish(
                    &self.scope.path(target).unwrap(),
                    &Snapshot::file(bytes, 0o600),
                )
                .unwrap();
            }
        }

        #[test]
        fn supplements_only_verified_legacy_ownership() {
            let fixture = Fixture::new();
            let text = fixture.chunks.join("\n");
            fixture.write(CODEX_TOML, text.as_bytes());
            let (key, hash) = &fixture.pairs[1];
            let mut legacy = fixture.legacy.clone();
            legacy["codex_trust"] =
                json!([{"key":key,"hash":hash,"text":format!("\n{}", fixture.chunks[1])}]);
            let mut expected = legacy.clone();
            let (key, hash) = &fixture.pairs[0];
            expected["codex_trust"]
                .as_array_mut()
                .unwrap()
                .push(json!({"key":key,"hash":hash,"text":fixture.chunks[0]}));

            let paths = [CODEX, CODEX_TOML, LEGACY];
            let before = paths.map(|path| fixture.scope.snapshot(path).unwrap());
            let added = reconcile_legacy_trust(&fixture.scope, &mut legacy).unwrap();
            assert_eq!(added, [fixture.pairs[0].clone()]);
            assert_eq!(legacy, expected);
            assert!(reconcile_legacy_trust(&fixture.scope, &mut legacy)
                .unwrap()
                .is_empty());
            assert_eq!(legacy, expected);
            assert_eq!(
                paths.map(|path| fixture.scope.snapshot(path).unwrap()),
                before
            );

            // The downstream removal only consumes the two receipted entries.
            let mut remaining = text;
            for receipt in legacy_trust(&legacy).unwrap().iter().rev() {
                let range = removable(&remaining, receipt).unwrap().unwrap();
                remaining.replace_range(range, "");
            }
            assert_eq!(remaining, format!("\n{}", fixture.chunks[2]));
        }

        #[test]
        fn skips_disabled_modified_and_noncanonical_entries() {
            let fixture = Fixture::new();
            let (key, hash) = &fixture.pairs[0];
            let canonical = &fixture.chunks[0];
            for candidate in [
                String::new(),
                trust_chunk(key, "sha256:changed"),
                format!("{canonical}enabled = false\n"),
                format!("{canonical}extra = true\n"),
                format!("  {canonical}"),
                format!(
                    "hooks.state.{} = {{ trusted_hash = {} }}\n",
                    json!(key),
                    json!(hash)
                ),
                format!("{canonical}\n{}", trust_chunk(&format!("{key} "), hash)),
            ] {
                let text = format!("{candidate}\n{}", fixture.chunks[1]);
                fixture.write(CODEX_TOML, text.as_bytes());
                let mut legacy = fixture.legacy.clone();
                let added = reconcile_legacy_trust(&fixture.scope, &mut legacy).unwrap();
                assert_eq!(added, [fixture.pairs[1].clone()], "{candidate}");
                assert_eq!(legacy_trust(&legacy).unwrap().len(), 1);
            }
        }

        #[test]
        fn rejects_ambiguous_or_disabled_migrations_without_supplementing() {
            let fixture = Fixture::new();
            let canonical = fixture.chunks.join("\n");
            for text in [
                format!("[features]\nhooks = false\n\n{canonical}"),
                format!("other = '''\n{}'''\n\n{canonical}", fixture.chunks[1]),
            ] {
                fixture.write(CODEX_TOML, text.as_bytes());
                let mut legacy = fixture.legacy.clone();
                assert!(reconcile_legacy_trust(&fixture.scope, &mut legacy).is_err());
                assert_eq!(legacy, fixture.legacy);
            }

            fixture.write(CODEX_TOML, canonical.as_bytes());
            let first = &fixture.legacy["codex_hooks"][0];
            let mut duplicate = fixture.legacy.clone();
            duplicate["codex_hooks"]
                .as_array_mut()
                .unwrap()
                .push(first.clone());
            let mut extra_field = fixture.legacy.clone();
            extra_field["codex_hooks"][0]["hooks"][0]["commandWindows"] = json!("echo foreign");
            let mut unsupported = fixture.legacy.clone();
            unsupported["codex_hooks"][0]["matcher"] = json!("unknown");
            for mut legacy in [duplicate, extra_field, unsupported] {
                let before = legacy.clone();
                assert!(reconcile_legacy_trust(&fixture.scope, &mut legacy).is_err());
                assert_eq!(legacy, before);
            }
        }
    }
}
