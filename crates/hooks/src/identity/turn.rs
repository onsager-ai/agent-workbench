use super::{
    advice, approval_reference, block, decision_reference, field, has, nonblank, record_approval,
    sha256, Context, Findings,
};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

const STATE_LIMIT: u64 = 64 * 1024;
const TAIL_LIMIT: u64 = 256 * 1024;

struct Turn {
    path: PathBuf,
    id: Option<String>,
    state: Value,
    invalid: bool,
}

impl Turn {
    fn load(ctx: &Context<'_>) -> Option<Self> {
        let session = if ctx.harness == "antigravity" {
            ctx.paths.ambient.as_deref()?
        } else {
            ctx.session?
        };
        let path = super::state::turn_path(ctx.paths, ctx.harness, session);
        let (state, invalid) = match read_state(&path) {
            Ok(state) => (state, false),
            Err(_) => (Value::Null, true),
        };
        let id = match ctx.harness {
            "codex" => ctx
                .event
                .get("turn_id")
                .and_then(Value::as_str)
                .and_then(nonblank)
                .map(str::to_owned),
            "claude" => field(&state, "turn").map(str::to_owned),
            "antigravity" => {
                let prompt = ctx
                    .event
                    .get("lastUserInput")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let run = ctx
                    .db
                    .get()
                    .zip(ctx.caller.get())
                    .and_then(|(db, row)| super::state::active_run(db, &row.id));
                Some(if let Some(run) = run {
                    sha256(&json!([run, prompt]).to_string())
                } else {
                    sha256(prompt)
                })
            }
            _ => None,
        };
        Some(Self {
            path,
            id,
            state,
            invalid,
        })
    }

    fn current(&self) -> bool {
        !self.invalid && self.id.is_some() && field(&self.state, "turn") == self.id.as_deref()
    }

    fn approved(&self) -> bool {
        self.current() && self.state["approved"] == true
    }
}

pub(super) fn current_approval(ctx: &Context<'_>) -> (bool, Option<Value>) {
    if let Some(turn) = Turn::load(ctx).filter(|turn| ctx.manager && turn.approved()) {
        (
            true,
            field(&turn.state, "approval_ref")
                .and_then(decision_reference)
                .map(Value::String),
        )
    } else {
        (false, None)
    }
}

fn profile_id(value: &str) -> bool {
    !value.is_empty()
        && !value.chars().any(char::is_whitespace)
        && !matches!(value, "default" | "incognito" | "__proto__")
}

fn read_state(path: &Path) -> io::Result<Value> {
    let bytes = match super::state::read(path, STATE_LIMIT) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(error) => return Err(error),
    };
    let state: Value = serde_json::from_slice(&bytes)?;
    if !state.is_object()
        || state["count"].as_u64().is_none()
        || state["approved"].as_bool().is_none()
        || (has(&state, "turn") && field(&state, "turn").is_none())
        || (has(&state, "botProfile") && !state["botProfile"].as_str().is_some_and(profile_id))
        || (has(&state, "browser")
            && !state["browser"].as_array().is_some_and(|profiles| {
                profiles
                    .iter()
                    .all(|profile| profile.as_str().is_some_and(profile_id))
            }))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(state)
}

fn update(path: &Path, update: impl FnOnce(Value) -> io::Result<Value>) -> io::Result<Value> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let root = parent.parent().ok_or(io::ErrorKind::InvalidInput)?;
    // The installer normally creates the state root. Standalone hooks can
    // create turn state under the same location, checking both directories.
    fs::create_dir_all(root)?;
    super::state::trusted_directory(root)?;
    match fs::create_dir(parent) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    super::state::trusted_directory(parent)?;
    let lock = path.with_extension("lock");
    let mut lock_options = OpenOptions::new();
    lock_options
        .read(true)
        .write(true)
        .create(true)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        lock_options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        lock_options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let lock = lock_options.open(lock)?;
    if !lock.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    lock.try_lock().map_err(|_| io::ErrorKind::WouldBlock)?;
    let previous = read_state(path)?;
    let state = update(previous.clone())?;
    if state == previous {
        return Ok(state);
    }
    let temp = path.with_extension(format!("{}.{}.tmp", std::process::id(), now_ns()));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = serde_json::to_writer(&mut file, &state)
        .map_err(io::Error::from)
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result.map(|()| state)
}

fn now_ns() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

fn new_turn(previous: &Value, id: &str, prompt: &str) -> Value {
    let forwarded = prompt.trim_start().starts_with("[T3 Code:");
    let reference = (!forwarded)
        .then(|| approval_reference(Some(prompt), "Manager work approval: "))
        .flatten();
    let mut next = json!({"count": 0, "turn": id, "approved": reference.is_some()});
    if let Some(reference) = reference {
        next["approval_ref"] = Value::String(reference);
        let mut profiles = Vec::new();
        for line in prompt.lines() {
            if let Some((profile, url)) = line
                .strip_prefix("Browser task: ")
                .and_then(|line| line.split_once(' '))
            {
                if profile_id(profile)
                    && url_parts(url.trim_end()).is_some()
                    && !profiles.contains(&profile)
                {
                    profiles.push(profile);
                }
            }
        }
        if !profiles.is_empty() {
            next["browser"] = json!(profiles);
            next["grantPrompt"] = json!(sha256(prompt));
        }
    }
    if let Some(profile) = field(previous, "botProfile") {
        next["botProfile"] = json!(profile);
    }
    next
}

pub(super) fn prompt_submit(ctx: &Context<'_>, findings: &mut Findings) {
    if !ctx.manager || ctx.harness == "antigravity" {
        return;
    }
    let Some(turn) = Turn::load(ctx) else { return };
    let id = match ctx.harness {
        "claude" => format!("{}-{}", std::process::id(), now_ns()),
        "codex" => match turn.id {
            Some(id) => id,
            None => return,
        },
        _ => return,
    };
    let prompt = ctx
        .event
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("");
    if update(&turn.path, |previous| {
        if field(&previous, "turn") == Some(id.as_str()) {
            Ok(previous)
        } else {
            Ok(new_turn(&previous, &id, prompt))
        }
    })
    .is_err()
    {
        findings.push((
            "policy-error",
            "error",
            "Could not record the current Manager turn.".into(),
        ));
    }
}

pub(super) fn check(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    edit: bool,
    preview: Option<&str>,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) {
    let mut turn = Turn::load(ctx);
    if let Some(turn) = &mut turn {
        if ctx.harness == "antigravity" && ctx.manager && !turn.current() {
            let prompt = ctx
                .event
                .get("lastUserInput")
                .and_then(Value::as_str)
                .unwrap_or("");
            if let Some(id) = &turn.id {
                match update(&turn.path, |previous| {
                    if field(&previous, "turn") == Some(id.as_str()) {
                        Ok(previous)
                    } else {
                        Ok(new_turn(&previous, id, prompt))
                    }
                }) {
                    Ok(state) => turn.state = state,
                    Err(_) => {
                        turn.invalid = true;
                        findings.push((
                            "policy-error",
                            "error",
                            "Could not verify the current Manager turn.".into(),
                        ));
                    }
                }
            }
        }
    }
    if let Some(preview) = preview {
        if preview != "status" {
            browser(ctx, turn.as_ref(), preview, input, findings, approvals);
        }
    }
    if ctx.manager {
        if edit && !turn.as_ref().is_some_and(Turn::approved) && !memory_edit(ctx, input) {
            advice(findings, "manager-edit", "");
        }
        if let Some(turn) = turn.as_ref().filter(|turn| turn.current()) {
            count(ctx, turn, tool, input, findings);
        }
    }
}

fn memory_edit(ctx: &Context<'_>, input: &Value) -> bool {
    let file = ["file_path", "notebook_path", "TargetFile"]
        .into_iter()
        .find_map(|key| field(input, key));
    let Some(path) = file.map(Path::new) else {
        return false;
    };
    let cwd = ctx
        .event
        .get("cwd")
        .and_then(Value::as_str)
        .map(PathBuf::from);
    let path = if path.is_absolute() {
        path.to_owned()
    } else {
        let Some(cwd) = cwd else { return false };
        cwd.join(path)
    };
    let path = super::state::canonical_prefix(&path);
    let root = super::state::canonical_prefix(&ctx.paths.home.join(".claude/projects"));
    path.strip_prefix(root).is_ok_and(|relative| {
        let parts: Vec<_> = relative.components().collect();
        parts.len() >= 3
            && parts
                .iter()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
            && parts[1].as_os_str() == "memory"
    })
}

fn count(ctx: &Context<'_>, turn: &Turn, tool: &str, input: &Value, findings: &mut Findings) {
    if findings.iter().any(|finding| finding.1 == "block")
        || tool.is_empty()
        || matches!(
            tool,
            "t3_thread_send"
                | "t3_thread_configure"
                | "t3_thread_list"
                | "t3_thread_read"
                | "t3_thread_search"
                | "t3_environment_links"
                | "schedule_task"
                | "list_scheduled_tasks"
                | "delete_scheduled_task"
                | "CronCreate"
                | "CronDelete"
                | "ScheduleWakeup"
                | "preview_list"
                | "preview_close"
                | "t3_preview_list"
                | "t3_preview_close"
                | "watch_pull_request"
                | "t3_queue"
                | "send_to_user"
                | "t3_pending_request"
                | "t3_background_wait"
                | "orchestrator_capabilities"
                | "task_status"
                | "task_cancel"
                | "t3_thread_wait"
                | "SendMessage"
                | "TaskStop"
                | "Agent"
                | "Task"
                | "spawn_agent"
                | "delegate_task"
                | "AskUserQuestion"
                | "ToolSearch"
                | "pull_request_merge"
                | "pull_request_review"
                | "pull_request_respond"
                | "link_pull_request"
                | "link_pull_requests"
                | "unwatch_pull_request"
                | "pull_request_create"
                | "preview_status"
                | "t3_preview_status"
        )
        || (tool == "Skill" && input["skill"] == "loop")
        || startup_skill(ctx, tool, input)
        || (matches!(tool, "manage_task" | "manage_subagents")
            && !super::is_edit(ctx.harness, tool, input))
        || ctx.caller.get().is_some_and(|row| {
            row.top() && super::contains(&ctx.policy()["observer_threads"], &row.id)
        })
    {
        return;
    }
    let limit = if ctx.harness == "antigravity" { 8 } else { 5 };
    let mut counted = false;
    match update(&turn.path, |mut state| {
        if field(&state, "turn") == turn.id.as_deref() {
            let next = state["count"].as_u64().unwrap_or(0).saturating_add(1);
            state["count"] = json!(next);
            counted = true;
        }
        Ok(state)
    }) {
        Ok(state) if counted && state["count"].as_u64().unwrap_or(0) > limit => {
            advice(
                findings,
                "manager-work-limit",
                "The Manager work count is advisory. Separate permissions still apply.",
            );
        }
        Ok(_) => {}
        Err(_) => findings.push((
            "policy-error",
            "error",
            "Could not update the Manager work count.".into(),
        )),
    }
}

fn startup_skill(ctx: &Context<'_>, tool: &str, input: &Value) -> bool {
    if ctx.harness == "claude" && tool == "Skill" {
        return input["skill"] != "loop";
    }
    let target = match (ctx.harness, tool) {
        ("claude", "Read") => field(input, "file_path"),
        ("antigravity", "read_file") => {
            field(input, "Path").filter(|path| Path::new(path).is_absolute())
        }
        _ => None,
    };
    let Some(target) = target.filter(|target| !target.contains('\0')) else {
        return false;
    };
    let target = if let Some(relative) = target.strip_prefix("~/") {
        ctx.paths.home.join(relative)
    } else {
        let target = Path::new(target);
        if target.is_absolute() {
            target.to_owned()
        } else {
            let Some(cwd) = ctx.event.get("cwd").and_then(Value::as_str) else {
                return false;
            };
            Path::new(cwd).join(target)
        }
    };
    let target = super::state::canonical_prefix(&target);
    let config = |env_key, fallback| {
        std::env::var_os(env_key)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| ctx.paths.home.join(fallback))
            .join("skills")
    };
    [
        ctx.paths.home.join(".agents/skills"),
        config("CLAUDE_CONFIG_DIR", ".claude"),
        config("CODEX_HOME", ".codex"),
    ]
    .into_iter()
    .any(|root| {
        let root = super::state::canonical_prefix(&root);
        target != root && target.starts_with(root)
    })
}

fn browser(
    ctx: &Context<'_>,
    turn: Option<&Turn>,
    tool: &str,
    input: &Value,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) {
    if turn.is_some_and(|turn| turn.invalid) {
        block(
            findings,
            "manager-turn-grant",
            "Could not verify the browser session assignment.",
        );
        return;
    }
    let worker = !ctx.manager || !turn.is_some_and(Turn::current);
    let opened = field(input, "profileId").filter(|profile| profile_id(profile));
    let bound = turn.and_then(|turn| field(&turn.state, "botProfile"));
    let private = bound.or_else(|| (tool == "open").then_some(opened).flatten());
    let fresh = input["reuseExistingTab"] == false && !has(input, "tabId") && !has(input, "target");
    if let Some(profile) = private {
        let urls = &ctx.policy()["browser"]["profiles"][profile]["urls"];
        if !urls.is_array() {
            block(
                findings,
                "browser-profile",
                "This bot browser profile is not configured.",
            );
        } else if worker
            || !ctx.native_authority()
            || !turn.is_some_and(|turn| {
                turn.approved()
                    && super::contains(&turn.state["browser"], profile)
                    && (ctx.harness != "claude" || transcript_matches(ctx, &turn.state))
            })
        {
            block(findings, "browser-grant", "This bot browser profile needs a current approved Manager turn with a Browser task grant.");
        } else if tool == "evaluate" {
            block(
                findings,
                "browser-evaluate",
                "Script evaluation is blocked in a bot browser session.",
            );
        } else if tool == "open" && !fresh {
            block(
                findings,
                "browser-tab",
                "Bot browser opens require a fresh tab with no target or tab ID.",
            );
        } else if (tool == "navigate" || (tool == "open" && has(input, "url")))
            && !field(input, "url").is_some_and(|url| {
                super::rows(urls)
                    .filter_map(Value::as_str)
                    .any(|allowed| matches_url(url, allowed))
            })
        {
            block(
                findings,
                "browser-url",
                "The URL is outside the configured HTTPS prefixes.",
            );
        } else if tool == "open" && opened.is_some_and(|opened| opened != profile) {
            block(
                findings,
                "browser-profile-switch",
                "Use a fresh session to open a different bot browser profile.",
            );
        } else if tool == "open" && opened.is_some() {
            let Some(turn) = turn else { return };
            if update(&turn.path, |mut state| {
                if field(&state, "turn") != turn.id.as_deref()
                    || field(&state, "botProfile").is_some_and(|id| id != profile)
                {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                state["botProfile"] = json!(profile);
                Ok(state)
            })
            .is_err()
            {
                block(
                    findings,
                    "browser-state",
                    "Could not record the bot browser profile for this session.",
                );
            }
        }
        if !findings.iter().any(|finding| finding.1 == "block") {
            let reference = turn
                .and_then(|turn| field(&turn.state, "approval_ref"))
                .and_then(decision_reference);
            record_approval(approvals, "browser-grant", reference);
        }
    } else if worker {
        advice(findings, "browser-manager", "");
        if ctx.read_only() || tool != "open" {
            block(
                findings,
                "browser-state",
                "Use a fresh incognito session for public browser work.",
            );
        } else if input["profileId"] != "incognito" || !fresh {
            block(
                findings,
                "browser-tab",
                "Use a fresh incognito tab with no target or tab ID.",
            );
        }
    }
}

fn url_parts(url: &str) -> Option<(String, &str)> {
    if url
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
    {
        return None;
    }
    let (scheme, rest) = url.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let split = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (origin, rest) = rest.split_at(split);
    let origin = origin.strip_suffix(":443").unwrap_or(origin);
    let path = rest
        .split(['?', '#'])
        .next()
        .filter(|path| !path.is_empty())
        .unwrap_or("/");
    // Proxy/browser URL parsers may normalize encoded dots, slash, or escapes.
    // Reject encoded path segments and dot segments before matching a prefix.
    if origin.is_empty()
        || origin.contains('@')
        || !origin
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".:-[]".contains(&byte))
        || path.contains('%')
        || path.split('/').any(|segment| matches!(segment, "." | ".."))
    {
        return None;
    }
    Some((origin.to_ascii_lowercase(), path))
}

fn matches_url(url: &str, allowed: &str) -> bool {
    url_parts(url)
        .zip(url_parts(allowed))
        .is_some_and(|((origin, path), (allowed, base))| {
            origin == allowed
                && (path == base
                    || path
                        .strip_prefix(base)
                        .is_some_and(|remaining| base.ends_with('/') || remaining.starts_with('/')))
        })
}

fn transcript_matches(ctx: &Context<'_>, state: &Value) -> bool {
    let Some(digest) = field(state, "grantPrompt") else {
        return false;
    };
    let Some(path) = ctx
        .event
        .get("transcript_path")
        .and_then(Value::as_str)
        .map(Path::new)
    else {
        return false;
    };
    let Some(session) = ctx.session else {
        return false;
    };
    let expected = format!("{session}.jsonl");
    let root = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| ctx.paths.home.join(".claude"))
        .join("projects");
    if path.file_name().and_then(|name| name.to_str()) != Some(expected.as_str())
        || !path.starts_with(root)
    {
        return false;
    }
    let Ok(mut file) = super::state::open(path) else {
        return false;
    };
    let Ok(length) = file.metadata().map(|meta| meta.len()) else {
        return false;
    };
    if file
        .seek(SeekFrom::Start(length.saturating_sub(TAIL_LIMIT)))
        .is_err()
    {
        return false;
    }
    let mut latest = None;
    for line in BufReader::new(std::io::Read::take(file, TAIL_LIMIT)).lines() {
        let Ok(line) = line else { return false };
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if entry["type"] != "user" || entry["isMeta"] == true || entry["isSidechain"] == true {
            continue;
        }
        let content = &entry["message"]["content"];
        let text = if let Some(text) = content.as_str() {
            text.to_owned()
        } else {
            super::rows(content)
                .filter(|block| block["type"] == "text")
                .filter_map(|block| block["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        };
        if !text.is_empty() {
            latest = Some(sha256(&text));
        }
    }
    latest.as_deref() == Some(digest)
}
