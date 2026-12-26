use crate::protocol::Harness;
use serde_json::{json, Map, Value};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use time::{format_description, OffsetDateTime};
use uuid::Uuid;

const SCHEMA: &str = "awb-hook/v1";
type Row = Map<String, Value>;

pub(crate) fn home() -> PathBuf {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env_path(key).unwrap_or_else(|| PathBuf::from("."))
}

pub(crate) fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn state_directory(home: &Path) -> PathBuf {
    env_path("AGENT_WORKBENCH_STATE_HOME")
        .or_else(|| env_path("XDG_STATE_HOME"))
        .unwrap_or_else(|| home.join(".local/state"))
        .join("agent-workbench")
}

fn id<'a>(value: &'a str, punctuation: &[u8]) -> Option<&'a str> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || punctuation.contains(&c))
    {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    let credential = [
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "sk-",
        "xoxb-",
        "xoxa-",
        "xoxp-",
        "xoxr-",
        "xoxs-",
    ]
    .into_iter()
    .any(|prefix| lower.starts_with(prefix))
        || (lower.starts_with("akia")
            && lower.len() == 20
            && lower.bytes().all(|c| c.is_ascii_alphanumeric()))
        || (lower.starts_with("eyj") && lower.contains(".eyj"));
    (!credential).then_some(value)
}

fn identifier(value: Option<&str>) -> Option<&str> {
    id(value?, b"_.:-")
}

fn tool_name(value: Option<&str>) -> Option<&str> {
    id(value?, b"_-")
}

fn namespace(tool: Option<&str>, wrapper: bool) -> Option<&str> {
    let tool = tool?;
    if wrapper || tool.starts_with("mcp_t3-code_") {
        return Some("t3_code");
    }
    if let Some((server, _)) = tool
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
    {
        return if matches!(
            server,
            "t3_code" | "t3-code" | "t3_code_direct" | "t3-code-direct" | "t3-code_direct"
        ) {
            Some("t3_code")
        } else {
            tool_name(Some(server))
        };
    }
    (!tool.starts_with("mcp_") && tool != "call_mcp_tool").then_some("native")
}

fn lane(cwd: Option<&str>, home: &Path) -> Option<String> {
    let cwd = cwd.filter(|cwd| !cwd.is_empty())?;
    let cwd = crate::lexical(&env::current_dir().unwrap_or_default().join(cwd));
    if cwd == crate::lexical(home) {
        return None;
    }
    let mut label = String::new();
    for character in cwd.file_name()?.to_str()?.to_lowercase().chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
            label.push(character);
        } else if !label.ends_with('-') {
            label.push('-');
        }
    }
    let label: String = label
        .trim_start_matches(|c: char| !c.is_ascii_alphanumeric())
        .chars()
        .take(64)
        .collect();
    identifier(Some(
        label.trim_end_matches(|c: char| !c.is_ascii_alphanumeric()),
    ))
    .map(str::to_owned)
}

fn machine() -> Option<String> {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];
        // The buffer is writable for the length supplied to gethostname.
        if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
            return None;
        }
        let end = buffer.iter().position(|&byte| byte == 0)?;
        identifier(std::str::from_utf8(&buffer[..end]).ok()).map(str::to_owned)
    }
    #[cfg(not(unix))]
    {
        identifier(env::var("COMPUTERNAME").ok().as_deref()).map(str::to_owned)
    }
}

pub(crate) fn environment_id(home: &Path) -> Option<String> {
    let t3 = env_path("T3CODE_HOME").unwrap_or_else(|| home.join(".t3"));
    let data = metadata_prefix(&t3.join("userdata/environment-id"), 1024).ok()?;
    if data.len() == 1024 {
        return None;
    }
    identifier(std::str::from_utf8(&data).ok().map(str::trim)).map(str::to_owned)
}

pub(crate) fn metadata_prefix(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let file = open_metadata(path)?;
    let mut bytes = Vec::new();
    file.take(limit).read_to_end(&mut bytes)?;
    Ok(bytes)
}

pub(crate) fn open_metadata(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "expected a regular file",
        ));
    }
    Ok(file)
}

fn provenance(kind: &str, revision: Option<&str>, status: &str) -> Value {
    json!({"source_kind": kind, "source_revision": revision, "linkage_status": status})
}

fn unavailable() -> Value {
    json!({"source_kind": null, "source_revision": null, "linkage_status": "unavailable"})
}

fn utc_now() -> String {
    format_description::parse_borrowed::<1>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
    )
    .ok()
    .and_then(|format| OffsetDateTime::now_utc().format(&format).ok())
    .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into())
}

pub(crate) fn prompt_triage(state: &Path, prompt: Option<&str>) -> String {
    let start = std::time::Instant::now();
    let inspection = crate::protocol::inspect_prompt(prompt.unwrap_or_default());
    let time = utc_now();
    let action = if inspection.reason.is_some() {
        "keep"
    } else {
        "drop-candidate"
    };
    let row = json!({
        "message_id": inspection.message_id,
        "sender_thread_id": inspection.sender_thread_id,
        "reason": inspection.reason, "action": action, "time": time,
        "latency_ms": start.elapsed().as_millis() as u64,
    });
    let rows = [row
        .as_object()
        .expect("prompt triage produces an object")
        .clone()];
    if append(&state.join("prompt-triage"), &time[..10], &rows, true).is_err() {
        return "awb triage: keep (guard: audit-write)".into();
    }
    match inspection.reason {
        Some(reason) => format!("awb triage: keep (guard: {reason})"),
        None => format!("awb triage: {action}"),
    }
}

pub(crate) struct Audit {
    harness: Harness,
    base: Value,
    rules: Vec<Value>,
    approvals: Vec<Value>,
    projection: Option<Value>,
}

impl Audit {
    pub(crate) fn new(harness: Harness) -> Self {
        // Match the millisecond precision of JavaScript Date#toISOString().
        let time = utc_now();
        let release = include_str!("../../../package.json")
            .lines()
            .find_map(|line| {
                line.trim()
                    .strip_prefix("\"version\": \"")?
                    .strip_suffix("\",")
            });
        Self {
            harness,
            base: json!({
                "schema": SCHEMA, "invocation_id": Uuid::new_v4().to_string(), "time": time,
                "machine": machine(), "host": harness.name(), "harness": harness.name(),
                "lane": null, "lane_id": null, "tool": null, "tool_namespace": null,
                "awb_version": release, "hook_event": null, "origin_id": null,
                "harness_session_id": null, "turn_id": null, "call_id": null, "parent_call_id": null,
                "t3_environment_id": null, "t3_thread_id": null, "t3_run_id": null, "policy_revision": null,
            }),
            rules: Vec::new(),
            approvals: Vec::new(),
            projection: None,
        }
    }

    /// Record the expected pin separately from the observed v3 policy.
    /// This stays meaningful even if reading or matching a layer fails.
    pub(crate) fn guard_revision(&mut self, digest: &str) {
        self.base["guard_revision"] = json!(digest);
    }

    pub(crate) fn capture(&mut self, event: &Row, home: &Path, wrapper: bool) {
        let hook_event = self.harness.hook_event(event).filter(|name| {
            matches!(
                *name,
                "PreToolUse" | "PostToolUse" | "UserPromptSubmit" | "Stop"
            )
        });
        let tool_event = matches!(hook_event, Some("PreToolUse" | "PostToolUse"));
        let tool = tool_name(tool_event.then(|| self.harness.raw_tool(event)).flatten());
        let session_key = match self.harness {
            Harness::Antigravity => "conversationId",
            Harness::Copilot if !self.harness.copilot_compatible(event) => "sessionId",
            _ => "session_id",
        };
        let thread = env::var("T3CODE_THREAD_ID").ok();
        let thread = identifier(thread.as_deref().map(str::trim));
        let field = |key| event.get(key).and_then(Value::as_str);
        let codex = self.harness == Harness::Codex;
        let call = if !tool_event || self.harness == Harness::Copilot {
            None
        } else if self.harness == Harness::Antigravity {
            identifier(
                event
                    .get("toolCall")
                    .and_then(|call| call.get("id"))
                    .and_then(Value::as_str),
            )
        } else {
            identifier(field("tool_use_id"))
        };
        self.base["lane"] = json!(lane(field("cwd"), home));
        self.base["tool"] = json!(tool);
        self.base["tool_namespace"] = json!(namespace(tool, wrapper));
        self.base["hook_event"] = json!(hook_event);
        self.base["harness_session_id"] = json!(identifier(field(session_key)));
        self.base["turn_id"] = json!(identifier(codex.then(|| field("turn_id")).flatten()));
        self.base["call_id"] = json!(call);
        self.base["parent_call_id"] = json!(identifier(
            (codex && tool_event)
                .then(|| field("parent_tool_use_id"))
                .flatten()
        ));
        self.base["t3_thread_id"] = json!(thread);
        self.base["t3_environment_id"] = json!(thread.and_then(|_| environment_id(home)));
    }

    pub(crate) fn advisory(&mut self, rule: &str, group: &str, tool: Option<&str>) {
        if self.rules.iter().any(|row| {
            row["rule"] == rule && row["group"] == group && row["decision"] == "would-deny"
        }) {
            return;
        }
        let outcome = if group == "default" {
            "override"
        } else {
            "warn"
        };
        self.rules.push(json!({"rule": rule, "group": group, "outcome": outcome, "tool": tool_name(tool), "decision": "would-deny"}));
    }

    pub(crate) fn rule(&mut self, rule: &str, group: &str, outcome: &str, tool: Option<&str>) {
        self.rules.push(
            json!({"rule": rule, "group": group, "outcome": outcome, "tool": tool_name(tool)}),
        );
    }

    pub(crate) fn block(&mut self, rule: &str, role: &str, model: Option<&str>) {
        self.rules.push(json!({"rule": rule, "group": "hard", "outcome": "block", "tool": null, "role": role, "model": model}));
    }

    pub(crate) fn project(&mut self, projection: Option<Value>) {
        if self.projection.is_none() {
            self.projection = projection;
        }
    }

    pub(crate) fn approval_used(
        &mut self,
        rule: &str,
        group: &str,
        reference: Option<&Value>,
        tool: Option<&str>,
    ) {
        let reference = identifier(reference.and_then(Value::as_str));
        if !self
            .approvals
            .iter()
            .any(|row| row["rule"] == rule && row["decision_ref"].as_str() == reference)
        {
            self.approvals.push(json!({
                "rule": rule, "group": group, "outcome": "override", "decision": "approval-used",
                "decision_ref": reference, "tool": tool_name(tool),
            }));
        }
    }

    fn metadata(&self, revision: Option<&str>) -> Row {
        let mut base = self
            .base
            .as_object()
            .expect("audit base is an object")
            .clone();
        let projection = self.projection.as_ref();
        let ambiguous = projection.is_some_and(|projection| projection["ambiguous"] == true);
        let generation = projection
            .and_then(|projection| projection["roster_generation"].as_u64())
            .map(|value| value.to_string());
        if let Some(projection) = projection {
            let thread = (!ambiguous)
                .then(|| identifier(projection["t3_thread_id"].as_str()))
                .flatten();
            let environment =
                thread.and_then(|_| identifier(projection["t3_environment_id"].as_str()));
            let lane_id = environment
                .and(generation.as_deref())
                .and_then(|_| identifier(projection["lane_id"].as_str()));
            base.insert("t3_thread_id".into(), json!(thread));
            base.insert("t3_environment_id".into(), json!(environment));
            base.insert("lane_id".into(), json!(lane_id));
        }
        let ambient = |field: &str, source: &str, source_revision: Option<&str>| {
            if base[field].is_null() {
                unavailable()
            } else {
                provenance(source, source_revision, "ambient_hint")
            }
        };
        let native = |field: &str, source: &str| {
            if base[field].is_null() {
                unavailable()
            } else {
                provenance(source, Some(SCHEMA), "native")
            }
        };
        let environment = if projection.is_some() && !base["t3_environment_id"].is_null() {
            provenance("t3_environment_file", None, "verified")
        } else {
            ambient("t3_environment_id", "t3_environment_file", None)
        };
        let thread = if ambiguous || projection.is_some() && !base["t3_thread_id"].is_null() {
            provenance(
                "t3_provider_projection",
                Some("v2"),
                if ambiguous { "ambiguous" } else { "verified" },
            )
        } else {
            ambient("t3_thread_id", "t3_environment_variable", None)
        };
        let mut sources = json!({
            "invocation_id": provenance("hook_runtime", Some(SCHEMA), "verified"),
            "harness": provenance("hook_registration", Some(SCHEMA), "verified"),
            "origin_id": unavailable(), "lane": ambient("lane", "workspace_label", Some(SCHEMA)),
            "lane_id": if base["lane_id"].is_null() { unavailable() } else {
                provenance("roster_snapshot", generation.as_deref(), "verified")
            },
            "harness_session_id": native("harness_session_id", "hook_stdin"),
            "turn_id": native("turn_id", "hook_stdin"),
            "call_id": native("call_id", "hook_stdin"),
            "parent_call_id": native("parent_call_id", "hook_stdin"),
            "t3_environment_id": environment,
            "t3_thread_id": thread,
            "t3_run_id": unavailable(),
            "tool_namespace": native("tool_namespace", "hook_tool_adapter"),
            "policy_revision": revision.map(|value| provenance("compiled_workers", Some(value), "verified")).unwrap_or_else(unavailable),
        });
        if let Some(pin) = base.get("guard_revision").and_then(Value::as_str) {
            sources["guard_revision"] = provenance("hook_registration", Some(pin), "ambient_hint");
        }
        base.insert("policy_revision".into(), json!(revision));
        base.insert("provenance".into(), sources);
        base
    }

    pub(crate) fn required_failover(
        &mut self,
        state: &Path,
        receipts: &[(Value, Option<String>)],
        revision: Option<&str>,
    ) -> io::Result<()> {
        let base = self.metadata(revision);
        let day = receipt_day(&base);
        let directory = state.join("denials");
        let pending = rule_rows(&base, std::mem::take(&mut self.rules));
        if !pending.is_empty() {
            let _ = append(&directory, day, &pending, false);
        }
        let records = receipts
            .iter()
            .map(|(receipt, tool)| {
                // The evaluator supplies an intent. The adapter owns its audit
                // schema and excludes every other field from the serialized row.
                let fixed = [
                    ("rule", "chief-routing-failover"),
                    ("group", "default"),
                    ("outcome", "override"),
                    ("decision", "exception-used"),
                    ("origin", "user"),
                    ("scope", "host"),
                ];
                let mut row = Row::new();
                for (key, expected) in fixed {
                    if receipt.get(key).and_then(Value::as_str) != Some(expected) {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "invalid failover receipt",
                        ));
                    }
                    row.insert(key.into(), json!(expected));
                }
                row.insert("tool".into(), json!(tool_name(tool.as_deref())));
                Ok(Value::Object(row))
            })
            .collect::<io::Result<Vec<_>>>()?;
        append(&directory, day, &rule_rows(&base, records), false)
    }

    pub(crate) fn finish(mut self, state: &Path, outcome: &str, revision: Option<&str>) {
        let base = self.metadata(revision);
        if outcome == "allow" {
            self.rules.append(&mut self.approvals);
        }
        let entries = rule_rows(&base, self.rules);
        let day = receipt_day(&base);
        if !entries.is_empty() {
            let _ = append(&state.join("denials"), day, &entries, false);
        }

        // A rule write can fail independently of the invocation receipt.
        let mut invocation = base.clone();
        invocation.extend([
            ("event_kind".into(), json!("invocation")),
            ("rule".into(), Value::Null),
            ("group".into(), Value::Null),
            ("outcome".into(), json!(outcome)),
        ]);
        let _ = append(&state.join("invocations"), day, &[invocation], false);
    }
}

fn receipt_day(base: &Row) -> &str {
    &base["time"].as_str().expect("audit time is a string")[..10]
}

fn rule_rows(base: &Row, records: Vec<Value>) -> Vec<Row> {
    records
        .into_iter()
        .map(|record| {
            let mut row = base.clone();
            row.extend(record.as_object().expect("audit rule is an object").clone());
            row.insert("event_kind".into(), json!("rule"));
            if row["tool"].is_null() {
                row.insert(
                    "tool".into(),
                    if row["outcome"] == "block" && base["tool"].is_null() {
                        json!("unknown")
                    } else {
                        base["tool"].clone()
                    },
                );
            }
            row
        })
        .collect()
}

fn append(directory: &Path, day: &str, entries: &[Row], _private_mode: bool) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        builder.mode(0o700);
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    builder.create(directory)?;
    let path = directory.join(format!("{day}.jsonl"));
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let mut file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "audit must be a regular file",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if _private_mode && metadata.permissions().mode() & 0o777 != 0o600 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "audit must have mode 0600",
            ));
        }
    }
    let mut lines = Vec::new();
    for entry in entries {
        serde_json::to_writer(&mut lines, entry)?;
        lines.push(b'\n');
    }
    file.write_all(&lines)
}
