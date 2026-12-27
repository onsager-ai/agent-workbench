//! Native adapters for the supported harness hook protocols.

mod audit;
pub mod contained;
pub mod delegated;
mod guard;
mod identity;
mod protocol;
mod runtime_paths;
mod shell;
pub mod workspace;

pub use guard::{uses_t3_run, valid_t3_run_pin};
pub use identity::decision_credentials;
pub use resources::workspace::WORKSPACE_CONFIG;
pub use workspace::execute_workspace;

use audit::{env_path, home, metadata_prefix, state_directory, Audit};
use protocol::{additional_context, Children, Harness, Request};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use shell::admission;
use std::{
    cell::OnceCell,
    collections::VecDeque,
    env, fs,
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
};

const MAX_INPUT: u64 = 4 * 1024 * 1024;
const JOURNALS: &[&str] = &[
    "upgrade/native-pending.json",
    "upgrade/pending.json",
    "rust-install.pending.json",
];
const JOURNAL_REASON: &str = "Could not verify the installed AWB runtime. Ask the operator to finish or recover the interrupted installation.";
const OPERATOR_ERROR: &str = "Could not verify the AWB command. Use literal AWB arguments and separate npm exec arguments with --.";
const STOP_WARNING: &str = "WB_MSG footers belong only in t3_thread_send message bodies. Remove the footer from this reply.";
const FAILOVER_RECEIPT_ERROR: &str =
    "Could not record the Chief PM failover audit event. Send through the Coordinator.";
type JobAdmission = fn(&str, &Path, &Path) -> bool;

/// Dispatches `awb hook <harness> ...` and returns its process status.
/// Assigned workspace writes require the separate [execute_workspace] entry
/// in the trusted native dispatcher.
pub fn run(args: &[String]) -> i32 {
    run_hook(args, None)
}

/// Dispatches a hook with the CLI's read-only registered-job admission check.
pub fn run_with_job_admission(args: &[String], admit: JobAdmission) -> i32 {
    run_hook(args, Some(admit))
}

fn run_hook(args: &[String], admit: Option<JobAdmission>) -> i32 {
    let Some(harness) = args.first().and_then(|value| Harness::parse(value)) else {
        eprintln!("agent-workbench: usage: awb hook <claude|codex|antigravity|copilot>");
        return 2;
    };
    let guard = guard::Guard::parse(harness, &args[1..]);
    let selected_home = match &guard {
        Some(Ok(guard)) => guard.home.map(Path::to_path_buf),
        Some(Err(_)) => None,
        None => match hook_argument(args, "--home") {
            Some(value) if Path::new(value).is_absolute() => Some(PathBuf::from(value)),
            Some(_) => {
                eprintln!("agent-workbench: hook --home requires an absolute path.");
                return 2;
            }
            None => None,
        },
    };
    if guard.is_none() && args.iter().skip(1).any(|arg| arg == "--print-config") {
        return print_config(harness, selected_home.as_deref());
    }
    let mut audit = Audit::new(harness);
    let mut bytes = Vec::new();
    let home = selected_home.as_ref().cloned().unwrap_or_else(home);
    let state = if selected_home.is_some() {
        home.join(".local/state/agent-workbench")
    } else {
        state_directory(&home)
    };
    let guard = match guard {
        Some(Ok(guard)) => {
            audit.guard_revision(guard.digest);
            Some(guard)
        }
        Some(Err(reason)) => return deny_guard(harness, audit, &state, reason),
        None => None,
    };
    let event = io::stdin()
        .lock()
        .take(MAX_INPUT + 1)
        .read_to_end(&mut bytes)
        .ok()
        .filter(|_| bytes.len() as u64 <= MAX_INPUT)
        .and_then(|_| serde_json::from_slice::<Map<String, Value>>(&bytes).ok());
    let Some(event) = event else {
        if guard.is_some() {
            return deny_guard(
                harness,
                audit,
                &state,
                "Could not read the declarative guard PreToolUse event.",
            );
        }
        audit.finish(&state, "error", None);
        return if harness == Harness::Copilot {
            copilot_error()
        } else {
            0
        };
    };
    let process_cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let workspace = match &guard {
        Some(guard) => match guard.workspace(harness, &event, &process_cwd) {
            Ok(workspace) => Some(workspace),
            Err(reason) => return deny_guard(harness, audit, &state, reason),
        },
        None => None,
    };
    let cwd = if workspace.is_some() {
        process_cwd.clone()
    } else {
        event
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|cwd| !cwd.is_empty())
            .map_or_else(|| process_cwd.clone(), |cwd| process_cwd.join(cwd))
    };
    let workers = Some(
        hook_argument(args, "--workers").map_or_else(|| state.join("workers.json"), PathBuf::from),
    );
    let policy = Policy::new(
        if harness == Harness::Copilot {
            None
        } else {
            workers
        },
        &process_cwd,
    );
    let antigravity_event = (harness == Harness::Antigravity).then(|| {
        let mut event = event.clone();
        event.insert("hook_event_name".into(), json!("PreToolUse"));
        event.remove("session_id");
        event
    });
    let context = Context {
        harness,
        event: antigravity_event.as_ref().unwrap_or(&event),
        home: &home,
        state: &state,
        cwd: &cwd,
        policy: &policy,
        paths: OnceCell::new(),
        admit,
    };

    let (outcome, reply) = match harness.hook_event(&event) {
        Some("PreToolUse") => match harness.request(&event) {
            Ok(request) => {
                audit.capture(
                    &event,
                    &home,
                    request
                        .as_ref()
                        .is_some_and(|request| request.t3_wrapper(harness)),
                );
                let mut decision = Evaluation::default();
                let has_request = request.is_some();
                let updated = request.as_ref().and_then(|request| {
                    inspect_request(
                        &context,
                        request,
                        &mut audit,
                        &mut decision,
                        cwd.as_path(),
                        0,
                    )
                });
                if let Some((guard, workspace)) = guard
                    .as_ref()
                    .zip(workspace.as_ref())
                    .filter(|_| decision.block.is_none())
                {
                    let checked = match (&request, &updated) {
                        (Some(request), None) => {
                            guard.check(harness, request, workspace, &event, &home, &state)
                        }
                        _ => Err("Could not verify the declarative guard tool request.".into()),
                    };
                    if let Err(reason) = checked {
                        decision.deny(guard::RULE, &reason);
                    }
                }
                if decision.block.is_none()
                    && !decision.protocol_error
                    && !decision.required.is_empty()
                    && audit
                        .required_failover(&state, &decision.required, policy.revision())
                        .is_err()
                {
                    decision.deny("chief-routing-failover", FAILOVER_RECEIPT_ERROR);
                }
                if let Some((rule, reason)) = decision.block {
                    let role = decision.role.unwrap_or_else(|| audit_role(harness, &event));
                    let model = (harness != Harness::Copilot)
                        .then(|| context.policy.denial_model(&event, &cwd))
                        .flatten();
                    audit.block(rule, role, model.as_deref());
                    let reply = match decision.enrolment_hint {
                        Some(hint) if !matches!(rule, "operator-command" | guard::RULE) => {
                            harness.deny(&format!("{reason} {hint}"))
                        }
                        _ => harness.deny(&reason),
                    };
                    ("block", Some(reply))
                } else if decision.protocol_error {
                    audit.finish(&state, "error", policy.revision());
                    return copilot_error();
                } else if let (Some(updated), Some(request)) = (updated, request) {
                    let overwrite = changed_fields(&request.input, &updated);
                    (
                        "allow",
                        Some(harness.rewrite(updated, overwrite, &decision.warnings.join(" "))),
                    )
                } else {
                    let reply = if !has_request && harness != Harness::Antigravity {
                        None
                    } else {
                        harness.allow(&decision.warnings.join(" "))
                    };
                    ("allow", reply)
                }
            }
            Err(()) => {
                audit.capture(&event, &home, false);
                audit.finish(&state, "error", policy.revision());
                return copilot_error();
            }
        },
        Some(kind @ ("UserPromptSubmit" | "PostToolUse" | "Stop")) => {
            audit.capture(&event, &home, false);
            ("observed", observed_event(&context, kind, &mut audit))
        }
        _ => {
            audit.capture(&event, &home, false);
            ("unknown", None)
        }
    };
    let status = reply.as_ref().map_or(0, emit);
    audit.finish(&state, outcome, policy.revision());
    status
}

fn deny_guard(harness: Harness, mut audit: Audit, state: &Path, reason: &str) -> i32 {
    audit.rule(guard::RULE, "hard", "block", None);
    audit.finish(state, "block", None);
    emit(&harness.deny(reason))
}

fn copilot_error() -> i32 {
    eprintln!("agent-workbench: Could not evaluate the Copilot preToolUse shell event.");
    2
}

fn emit(value: &Value) -> i32 {
    let mut out = io::stdout().lock();
    if serde_json::to_writer(&mut out, value).is_ok() && out.write_all(b"\n").is_ok() {
        0
    } else {
        1
    }
}

fn print_config(harness: Harness, selected_home: Option<&Path>) -> i32 {
    let Ok(path) = env::current_exe() else {
        return 1;
    };
    let quote = |value: &Path| {
        if cfg!(windows) {
            format!("\"{}\"", value.display())
        } else {
            format!("'{}'", value.to_string_lossy().replace('\'', "'\\''"))
        }
    };
    let mut command = format!("{} hook {}", quote(&path), harness.name());
    let mut args = vec![json!("hook"), json!(harness.name())];
    if let Some(home) = selected_home {
        command.push_str(&format!(" --home {}", quote(home)));
        args.extend([json!("--home"), json!(home)]);
    }
    let config = match harness {
        Harness::Copilot => json!({"version": 1, "hooks": {"preToolUse": [{
            "type": "command", "matcher": "bash|powershell", "exec": path, "args": args,
        }]}}),
        Harness::Antigravity => json!({"enabled": true, "PreToolUse": [{
            "matcher": "run_command", "hooks": [{"type": "command", "command": command}],
        }]}),
        Harness::Claude => {
            let hook = json!([{"type": "command", "command": command}]);
            json!({"hooks": {
                "PreToolUse": [{"matcher": ".*", "hooks": hook}],
                "UserPromptSubmit": [{"hooks": hook}], "Stop": [{"hooks": hook}],
                "PostToolUse": [
                    {"matcher": "Agent|Task", "hooks": hook},
                    {"matcher": "^mcp__t3[-_]code(?:_direct)?__t3_thread_send$", "hooks": hook},
                ],
            }})
        }
        Harness::Codex => {
            let hook = json!([{"type": "command", "command": command, "timeout": 30}]);
            json!({"hooks": {
                "PreToolUse": [{"hooks": hook}], "UserPromptSubmit": [{"hooks": hook}], "Stop": [{"hooks": hook}],
            }})
        }
    };
    emit(&config)
}

fn hook_argument<'a>(args: &'a [String], key: &str) -> Option<&'a str> {
    for (position, arg) in args.iter().enumerate().skip(1) {
        if let Some(file) = arg
            .strip_prefix(key)
            .and_then(|suffix| suffix.strip_prefix('='))
        {
            return Some(file);
        }
        if arg == key {
            return Some(args.get(position + 1).map_or("", String::as_str));
        }
    }
    None
}

struct Policy {
    file: Option<PathBuf>,
    loaded: OnceCell<Option<(Value, String)>>,
}

impl Policy {
    fn new(file: Option<PathBuf>, process_cwd: &Path) -> Self {
        Self {
            file: file
                .filter(|value| !value.as_os_str().is_empty())
                .map(|file| process_cwd.join(file)),
            loaded: OnceCell::new(),
        }
    }

    fn load(&self) -> Option<&Value> {
        self.loaded
            .get_or_init(|| {
                let bytes = metadata_prefix(self.file.as_ref()?, MAX_INPUT + 1).ok()?;
                if bytes.len() as u64 > MAX_INPUT {
                    return None;
                }
                let value = serde_json::from_slice::<Value>(&bytes).ok()?;
                value
                    .is_object()
                    .then(|| (value, format!("{:x}", Sha256::digest(bytes))))
            })
            .as_ref()
            .map(|(value, _)| value)
    }

    fn revision(&self) -> Option<&str> {
        self.loaded
            .get()?
            .as_ref()
            .map(|(_, revision)| revision.as_str())
    }

    fn profile(&self, cwd: &Path) -> Option<&Value> {
        let bundle = self.load()?;
        let cwd = resolve_links(cwd).unwrap_or_else(|| lexical(cwd));
        let profile = bundle
            .get("select")
            .and_then(Value::as_array)
            .and_then(|rules| {
                rules
                    .iter()
                    .find(|rule| {
                        field(rule, "path").is_some_and(|root| {
                            let root = Path::new(root);
                            cwd.starts_with(resolve_links(root).unwrap_or_else(|| lexical(root)))
                        })
                    })
                    .and_then(|rule| field(rule, "profile"))
            })
            .or_else(|| field(bundle, "profile"));
        match profile {
            Some(profile) if !profile.is_empty() => bundle.get("profiles")?.get(profile),
            _ => bundle.get("base"),
        }
    }

    fn denial_model(&self, event: &Map<String, Value>, cwd: &Path) -> Option<String> {
        let model = event.get("model")?.as_str()?.trim().to_ascii_lowercase();
        if model.len() > 80
            || model.contains("..")
            || model.split('/').count() > 3
            || !model.split('/').all(|segment| {
                !segment.is_empty()
                    && segment.len() <= 40
                    && segment.as_bytes()[0].is_ascii_alphanumeric()
                    && segment
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            })
        {
            return None;
        }
        let short = model.rsplit('/').next()?;
        let known = [
            "gpt-",
            "claude-opus-",
            "claude-sonnet-",
            "claude-haiku-",
            "gemini-",
            "deepseek-r",
            "deepseek-v",
            "o1",
            "o3",
            "o4",
        ]
        .into_iter()
        .any(|prefix| {
            short.strip_prefix(prefix).is_some_and(|tail| {
                (if prefix.starts_with('o') {
                    tail.is_empty() || tail.starts_with('-')
                } else {
                    tail.as_bytes().first().is_some_and(u8::is_ascii_digit)
                }) && tail.split('-').all(|part| {
                    part.bytes().all(|c| c.is_ascii_digit() || c == b'.')
                        || [
                            "luna", "sol", "astra", "terra", "mini", "nano", "turbo", "codex",
                            "pro", "preview", "latest", "neon", "hydrogen", "carbon", "flash",
                            "ultra", "lite", "high", "medium", "low", "distill", "base",
                            "instruct", "thinking", "non",
                        ]
                        .contains(&part)
                })
            })
        }) || matches!(short, "deepseek-chat" | "deepseek-reasoner");
        let permitted_provider = model.rsplit_once('/').is_none_or(|(provider, _)| {
            matches!(
                provider.strip_prefix("onsager/").unwrap_or(provider),
                "codex"
                    | "claude"
                    | "anthropic"
                    | "openai"
                    | "google"
                    | "openrouter/deepseek"
                    | "openrouter/anthropic"
                    | "openrouter/openai"
                    | "openrouter/google"
            )
        });
        let configured = !(known && permitted_provider)
            && self.profile(cwd).is_some_and(|config| {
                let policy = &config["policy"];
                let tiers = config["tiers"]
                    .as_object()
                    .into_iter()
                    .flat_map(|tiers| tiers.values());
                let pairs = policy["manager_model_pairs"]
                    .as_array()
                    .into_iter()
                    .flatten();
                tiers
                    .chain(pairs)
                    .filter_map(|entry| field(entry, "model"))
                    .chain(
                        [
                            &policy["manager_models"],
                            &policy["context"]["manager_models"],
                        ]
                        .into_iter()
                        .flat_map(|models| models.as_array().into_iter().flatten())
                        .filter_map(Value::as_str),
                    )
                    .any(|value| value.eq_ignore_ascii_case(&model))
            });
        (known && permitted_provider || configured).then_some(model)
    }
}

struct Context<'a> {
    harness: Harness,
    event: &'a Map<String, Value>,
    home: &'a Path,
    state: &'a Path,
    cwd: &'a Path,
    policy: &'a Policy,
    paths: OnceCell<ProtectedPaths>,
    admit: Option<JobAdmission>,
}

#[derive(Default)]
struct Evaluation {
    block: Option<(&'static str, String)>,
    enrolment_hint: Option<String>,
    warnings: Vec<String>,
    visited: usize,
    protocol_error: bool,
    role: Option<&'static str>,
    required: Vec<(Value, Option<String>)>,
}

impl Evaluation {
    fn deny(&mut self, rule: &'static str, reason: &str) {
        self.block.get_or_insert_with(|| (rule, reason.to_owned()));
    }

    fn record(&mut self, findings: &[(&'static str, &str, impl AsRef<str>)], audit: &mut Audit) {
        for &(rule, outcome, ref reason) in findings {
            let reason = reason.as_ref();
            match outcome {
                "advisory" => {
                    let group = match rule {
                        "policy-error"
                        | "worker-config-unavailable"
                        | "inherited-model"
                        | "schedule-authority"
                        | "thread-launch-authority"
                        | "thread-observation"
                        | "worker-persistent-automation"
                        | "unknown-automation" => "monitored",
                        _ => "default",
                    };
                    audit.advisory(rule, group, None);
                    if !reason.is_empty() && !self.warnings.iter().any(|warning| warning == reason)
                    {
                        self.warnings.push(reason.to_owned());
                    }
                }
                "block" => self.deny(rule, reason),
                "error" if matches!(rule, "operator-command" | "operator-command-error") => {
                    audit.rule("operator-command-error", "hard", "error", None);
                    self.deny(
                        "operator-command",
                        if reason.is_empty() {
                            OPERATOR_ERROR
                        } else {
                            reason
                        },
                    );
                }
                "error" if rule == "policy-error" => {
                    audit.advisory(rule, "monitored", None);
                    if !reason.is_empty() && !self.warnings.iter().any(|warning| warning == reason)
                    {
                        self.warnings.push(reason.to_owned());
                    }
                }
                "error" => {
                    audit.rule(rule, "monitored", "error", None);
                    if !reason.is_empty() && !self.warnings.iter().any(|warning| warning == reason)
                    {
                        self.warnings.push(reason.to_owned());
                    }
                }
                _ => {}
            }
        }
    }
}

fn inspect_request(
    context: &Context<'_>,
    request: &Request,
    audit: &mut Audit,
    result: &mut Evaluation,
    parent_cwd: &Path,
    depth: usize,
) -> Option<Value> {
    result.visited += 1;
    if depth > 12 || result.visited > 256 {
        return ambiguous(result, audit);
    }
    let cwd = request.cwd(parent_cwd);
    let commands = request.commands(context.harness);
    let edit = edit_tool(context.harness, &request.tool);
    let patch = context.harness == Harness::Codex && request.tool == "apply_patch";
    let children = match request.children(context.harness) {
        Ok(children) => children,
        Err(()) => return ambiguous(result, audit),
    };
    if (!commands.is_empty() || edit || patch || protected_operation(&request.tool))
        && interrupted(context)
    {
        result.deny("worker-config", JOURNAL_REASON);
        return None;
    }

    let dialect = shell_dialect(context.harness, request);
    let mut shell_findings = Vec::new();
    let mut parsed_commands = Vec::new();
    for command in &commands {
        let (findings, parsed) =
            shell::inspect_with_admission(command, &cwd, context.policy.file.as_deref(), dialect);
        shell_findings.extend(findings);
        parsed_commands.push(parsed);
    }
    if context.harness == Harness::Copilot {
        shell_findings.retain(|(rule, _, _)| {
            matches!(
                *rule,
                "operator-command"
                    | "operator-command-error"
                    | "protected-branch"
                    | "protected-branch-push"
                    | "protected-branch-reset"
                    | "force-push"
                    | "policy-error"
            )
        });
    }

    // Operator parser failures and mutations take priority over other findings.
    if let Some(&(rule, outcome, reason)) = shell_findings
        .iter()
        .filter(|(rule, outcome, _)| {
            matches!(*rule, "operator-command" | "operator-command-error") && *outcome != "advisory"
        })
        .min_by_key(|(_, outcome, _)| *outcome != "error")
    {
        // The legacy receipt includes independent shell advisories after its
        // parser error, then one hard denial for the invocation.
        result.record(&[(rule, outcome, reason)], audit);
        result.record(
            &shell_findings
                .iter()
                .copied()
                .filter(|(_, outcome, _)| *outcome == "advisory")
                .collect::<Vec<_>>(),
            audit,
        );
        return None;
    }

    let only_command = match commands.as_slice() {
        [command] => Some(*command),
        _ => None,
    };
    if parsed_commands.iter().any(|parsed| parsed.one_shot) {
        let id = only_command.and_then(admission::one_shot_id);
        let eligible = depth == 0
            && matches!(&children, Children::None)
            && dialect == "posix"
            && context.harness != Harness::Copilot
            && context.event.get("agent_id").is_none_or(Value::is_null)
            && context.event.get("agent_type").is_none_or(Value::is_null)
            && request
                .input
                .get("run_in_background")
                .is_none_or(|value| value.is_null() || value.as_bool() == Some(false))
            && request
                .input
                .get("Blocking")
                .is_none_or(|value| value.is_null() || value.as_bool() == Some(true))
            && (!matches!(request.tool.as_str(), "exec_command")
                || ["command", "cmd"].iter().all(|key| {
                    request
                        .input
                        .get(*key)
                        .is_none_or(|value| value.is_null() || value.is_string())
                }));
        let _ = context.policy.load();
        if eligible
            && id
                .zip(context.admit)
                .zip(context.policy.file.as_deref())
                .is_some_and(|((id, admit), workers)| admit(id, context.home, workers))
        {
            return None;
        }
        if shell_findings
            .iter()
            .any(|(rule, _, _)| *rule == "github-polling")
        {
            audit.advisory("github-polling", "monitored", None);
        }
        result.deny("one-shot-job", admission::ONE_SHOT_REASON);
        return None;
    }

    if context.harness == Harness::Copilot
        && shell_findings.iter().any(|&(rule, outcome, reason)| {
            (rule, outcome, reason)
                == (
                    "policy-error",
                    "error",
                    "Could not evaluate part of the AWB policy.",
                )
        })
        && !shell_findings
            .iter()
            .any(|&(_, outcome, _)| outcome == "block")
    {
        result.protocol_error = true;
        return None;
    }

    let mut prepared = if matches!(&children, Children::None) {
        prepare_input(context, request)
    } else {
        None
    };
    let _ = context.policy.load();
    let mut identity_findings = if context.harness == Harness::Copilot {
        identity::inspect(
            context.harness.name(),
            context.event,
            &request.tool,
            &request.input,
            context.home,
            context.state,
        )
    } else {
        let default_shell =
            request.input.get("shell").is_none() && request.input.get("login").is_none();
        let codex_commands: Vec<_> = parsed_commands
            .iter()
            .map(|command| &command.codex)
            .collect();
        let inspect_identity = |tool: &str| {
            let input = prepared.as_ref().unwrap_or(&request.input);
            let location = identity::Location {
                home: context.home,
                state: context.state,
                cwd: &cwd,
                workers: context.policy.file.as_deref(),
            };
            if tool == request.tool.as_str() && !commands.is_empty() {
                identity::inspect_pretool_shell(
                    context.harness.name(),
                    context.event,
                    tool,
                    input,
                    location,
                    &codex_commands,
                    default_shell,
                )
            } else {
                identity::inspect_pretool(
                    context.harness.name(),
                    context.event,
                    tool,
                    input,
                    location,
                )
            }
        };
        let automation = parsed_commands.iter().any(|command| command.automation);
        let host_job = parsed_commands.iter().any(|command| command.host_job)
            && context.policy.load().is_some_and(admission::has_host_job);
        // Shell automation uses the same local schedule authority and T3 run checks as CronCreate.
        let mut inspection = inspect_identity(if automation {
            "CronCreate"
        } else {
            &request.tool
        });
        if automation
            && !host_job
            && !inspection
                .findings
                .iter()
                .any(|finding| finding.1 == "block")
        {
            let schedule = inspection
                .findings
                .into_iter()
                .filter(|finding| finding.0 == "schedule-authority");
            inspection = inspect_identity(&request.tool);
            inspection.findings.extend(schedule);
        }
        result.role.get_or_insert(inspection.role);
        result.enrolment_hint = inspection.enrolment_hint;
        audit.project(inspection.projection);
        // Preserve the caller-specific denial before applying the generic write guard.
        for &(rule, outcome, ref reason) in &inspection.findings {
            if rule == "read-only-worker" && outcome == "block" {
                result.deny(rule, reason.as_ref());
            }
        }
        let share_help = default_shell && only_command.is_some_and(admission::share_help);
        let has_share = !share_help && parsed_commands.iter().any(|command| command.share);
        if has_share {
            if inspection.read_only {
                result.deny("read-only-worker", "Read-only Workers cannot edit files or run shell commands that change files or state.");
                return None;
            }
            for (&command, _) in commands
                .iter()
                .zip(&parsed_commands)
                .filter(|(_, parsed)| parsed.share)
            {
                if let Some(share) = admission::standalone_share(command) {
                    if !cfg!(windows) {
                        let paths = ProtectedPaths::new(context, &cwd);
                        let findings = admission::share_paths(share, context.home, &cwd, &paths);
                        result.record(&findings, audit);
                        if result.block.is_some() {
                            return None;
                        }
                    }
                } else {
                    result.record(
                        &[(
                            "manager-share-path",
                            "advisory",
                            admission::SHARE_COMMAND_REASON,
                        )],
                        audit,
                    );
                }
            }
        }
        if host_job && !inspection.read_only {
            result.record(&shell_findings, audit);
            result.deny(
                "host-job-admission",
                "Use the registered one-shot runner so this host can apply resource limits.",
            );
            return None;
        }
        if let Some(receipt) = inspection.required_failover {
            result.required.push((receipt, Some(request.tool.clone())));
        }
        for approval in inspection.approvals_used {
            if let Some((
                rule @ ("browser-grant" | "l3-approval"),
                group @ ("hard" | "default" | "monitored"),
            )) = field(&approval, "rule").zip(field(&approval, "group"))
            {
                audit.approval_used(
                    rule,
                    group,
                    approval.get("decision_ref"),
                    Some(&request.tool),
                );
            }
        }
        let mutation_dialect = if context.harness == Harness::Antigravity
            && request.tool == "run_command"
            && request.input.get("shell").is_none()
        {
            "posix"
        } else {
            dialect
        };
        let mutates = |command: &str, allow_memory| {
            if default_shell && commands.len() == 1 {
                !inspection.codex_shell_read
                    && shell::mutates(command, mutation_dialect, allow_memory)
            } else {
                shell::mutates_with_shell(
                    command,
                    mutation_dialect,
                    allow_memory,
                    default_shell && commands.len() == 1,
                )
            }
        };
        let shell_write = !share_help
            && (inspection.read_only || inspection.manager)
            && commands.iter().any(|command| mutates(command, false));
        if inspection.read_only && (shell_write || commands.len() > 1) {
            result.deny("read-only-worker", "Read-only Workers cannot edit files or run shell commands that change files or state.");
        }
        // A hard shell denial ends the request before Manager write advice.
        if inspection.manager
            && shell_write
            && !has_share
            && !shell_findings
                .iter()
                .any(|(_, outcome, _)| *outcome == "block")
        {
            let allow_memory = context.harness == Harness::Claude && mutation_dialect == "posix";
            let needs_approval = |command: &&str| {
                mutates(command, allow_memory)
                    && !(command.split_whitespace().next() == Some("ostrom-goal")
                        && !command.contains(['\n', ';', '&', '|', '<', '>', '$', '`']))
            };
            if commands.first().is_some_and(&needs_approval) {
                if !inspection.work_approved {
                    audit.advisory("manager-shell-write", "default", None);
                } else if commands.len() == 1
                    || commands.iter().all(|command| {
                        shell::mutates_with_shell(
                            command,
                            mutation_dialect,
                            allow_memory,
                            default_shell,
                        )
                    })
                {
                    audit.approval_used(
                        "manager-shell-write",
                        "default",
                        inspection.approval_ref.as_ref(),
                        None,
                    );
                }
            }
        }
        if inspection.manager
            && inspection.work_approved
            && (edit || patch)
            && !memory_only_edit(request, patch, context.home, &cwd)
        {
            audit.approval_used(
                "manager-edit",
                "default",
                inspection.approval_ref.as_ref(),
                None,
            );
        }
        if let Some(updated) = inspection.updated_input {
            prepared = Some(updated);
        }
        if inspection.manager && t3_route(&request.tool) == "delegate_task" {
            let input = prepared.as_ref().unwrap_or(&request.input);
            let task = field(input, "task").unwrap_or_default();
            if input.is_object() && !task.lines().any(|line| line == "Role: Worker") {
                let mut stamped = input.clone();
                stamped["task"] = json!(format!("Role: Worker\n{task}"));
                prepared = Some(stamped);
            }
        }
        inspection.findings.into_iter().map(|finding| {
            if automation && finding.0 == "worker-automation" && finding.1 == "block" {
                ("worker-automation", "block", "Only registered Managers can create, change, enable, or trigger schedules or persistent automation. Ask your Manager to schedule the work.".into())
            } else {
                finding
            }
        }).collect::<Vec<_>>()
    };
    if context.harness != Harness::Copilot && (edit || patch) {
        let local;
        let paths = if cwd == context.cwd {
            context
                .paths
                .get_or_init(|| ProtectedPaths::new(context, context.cwd))
        } else {
            local = ProtectedPaths::new(context, &cwd);
            &local
        };
        for (kind, rule, reason) in [
                (0, "exception-state", "Agent tools cannot change the AWB exception configuration or claims."),
                (1, "one-shot-state", "Agent tools cannot change the installed one-shot job policy, registry, or claims."),
                (2, "protected-config-write", "Agent tools cannot change installed credentials, grants, or trusted harness configuration."),
            ] {
                if writes_protected(paths, kind, patch, request, &cwd) {
                    result.deny(rule, reason);
                    // A protected edit never reaches the routine Manager write rule.
                    identity_findings.retain(|(id, outcome, _)| {
                        (*id, *outcome) != ("manager-edit", "advisory")
                    });
                    break;
                }
            }
    }
    result.record(&shell_findings, audit);
    result.record(&identity_findings, audit);

    match children {
        Children::None if result.block.is_none() => prepared,
        Children::None => None,
        Children::Wrapped {
            request: nested,
            path,
        } => {
            let updated = inspect_request(context, &nested, audit, result, &cwd, depth + 1)?;
            let mut outer = request.input.clone();
            let mut cursor = &mut outer;
            for key in path {
                cursor = &mut cursor[key];
            }
            *cursor = updated;
            Some(outer)
        }
        Children::Batch { requests, field } => {
            let mut updated = None;
            for (index, nested) in requests.iter().enumerate() {
                if result.visited >= 256 {
                    return ambiguous(result, audit);
                }
                if let Some(input) =
                    inspect_request(context, nested, audit, result, &cwd, depth + 1)
                {
                    let outer = updated.get_or_insert_with(|| request.input.clone());
                    if let Some(member) = outer[field][index].as_object_mut() {
                        for key in ["args", "input", "tool_input", "arguments", "parameters"] {
                            if let Some(value) = member.get_mut(key) {
                                *value = input.clone();
                            }
                        }
                    }
                }
            }
            updated
        }
    }
}

fn ambiguous(result: &mut Evaluation, audit: &mut Audit) -> Option<Value> {
    audit.advisory("policy-error", "monitored", None);
    result.deny("worker-config", "Could not verify this protected action.");
    None
}

fn protected_operation(tool: &str) -> bool {
    let route = t3_route(tool);
    route.starts_with("preview_")
        || route.starts_with("t3_preview_")
        || matches!(
            route,
            "Agent"
                | "Task"
                | "spawn_agent"
                | "run_command"
                | "exec_command"
                | "Bash"
                | "PowerShell"
                | "bash"
                | "powershell"
                | "manage_task"
                | "manage_subagents"
                | "invoke_subagent"
                | "define_subagent"
                | "swarm"
                | "run_workflow"
                | "CronCreate"
                | "CronDelete"
                | "ScheduleWakeup"
                | "ask_question"
                | "create_threads"
                | "delegate_task"
                | "request_secret"
                | "schedule_task"
                | "run_scheduled_task_now"
                | "delete_scheduled_task"
                | "t3_environment_link"
                | "t3_environment_unlink"
                | "t3_thread_send"
                | "t3_thread_launch"
                | "t3_thread_configure"
                | "watch_pull_request"
                | "unwatch_pull_request"
                | "pull_request_create"
                | "pull_request_merge"
        )
}

fn t3_route(tool: &str) -> &str {
    ["mcp__t3_code__", "mcp__t3_code_direct__"]
        .into_iter()
        .find_map(|prefix| tool.strip_prefix(prefix))
        .unwrap_or(tool)
}

fn interrupted(context: &Context<'_>) -> bool {
    let default = context.home.join(".local/state/agent-workbench");
    [default.as_path(), context.state].iter().any(|root| {
        [root.to_path_buf(), root.join("upgrade")]
            .into_iter()
            .any(|directory| match fs::symlink_metadata(&directory) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    !fs::metadata(&directory).is_ok_and(|target| target.is_dir())
                }
                Ok(metadata) => !metadata.is_dir(),
                Err(error) => error.kind() != io::ErrorKind::NotFound,
            })
            || JOURNALS
                .iter()
                .any(|name| match fs::symlink_metadata(root.join(name)) {
                    Ok(_) => true,
                    Err(error) => error.kind() != io::ErrorKind::NotFound,
                })
    })
}

fn audit_role(harness: Harness, event: &Map<String, Value>) -> &'static str {
    match harness {
        Harness::Claude
            if event.get("agent_id").is_none_or(Value::is_null)
                && event.get("agent_type").is_none_or(Value::is_null) =>
        {
            "manager"
        }
        Harness::Claude | Harness::Codex => "worker",
        Harness::Antigravity | Harness::Copilot => "unknown",
    }
}

fn shell_dialect(harness: Harness, request: &Request) -> &'static str {
    let explicit = field(&request.input, "shell").map(executable);
    if explicit.as_deref() == Some("cmd") {
        "cmd"
    } else if explicit
        .as_deref()
        .is_some_and(|value| matches!(value, "powershell" | "pwsh"))
        || request.tool.eq_ignore_ascii_case("powershell")
        || (cfg!(windows)
            && explicit.is_none()
            && matches!(harness, Harness::Codex | Harness::Antigravity))
    {
        "powershell"
    } else {
        "posix"
    }
}

fn executable(path: &str) -> String {
    let name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase();
    for suffix in [".exe", ".cmd", ".bat", ".ps1"] {
        if let Some(name) = name.strip_suffix(suffix) {
            return name.to_owned();
        }
    }
    name
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key)?.as_str()
}

fn changed_fields(original: &Value, updated: &Value) -> Value {
    Value::Object(
        updated
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(key, value)| original.get(*key) != Some(*value))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    )
}

fn edit_tool(harness: Harness, tool: &str) -> bool {
    if harness == Harness::Antigravity {
        matches!(
            tool,
            "write_to_file"
                | "replace_file_content"
                | "multi_replace_file_content"
                | "generate_image"
                | "write_file"
                | "edit_file"
                | "create_file"
                | "delete_file"
                | "file_delete"
                | "client_edit_file"
        )
    } else {
        matches!(tool, "Edit" | "Write" | "NotebookEdit" | "MultiEdit")
    }
}

fn patch_paths(source: &str) -> Option<Vec<&str>> {
    let mut lines = source.trim().lines();
    if lines.next()? != "*** Begin Patch" || lines.next_back()? != "*** End Patch" {
        return None;
    }
    let mut operation = "";
    let mut can_move = false;
    let mut paths = Vec::new();
    for line in lines {
        let header = ["Add", "Delete", "Update"].into_iter().find_map(|kind| {
            let (_, rest) = line.split_once("*** ")?;
            let (verb, path) = rest.split_once(" File: ")?;
            (line.starts_with("*** ") && verb == kind && !path.is_empty()).then_some((kind, path))
        });
        if let Some((kind, path)) = header {
            operation = kind;
            can_move = kind == "Update";
            paths.push(path);
            continue;
        }
        if let Some(path) = line
            .strip_prefix("*** Move to: ")
            .filter(|path| can_move && !path.is_empty())
        {
            paths.push(path);
        } else if !match operation {
            "Add" => line.starts_with('+'),
            "Update" => {
                line.starts_with([' ', '+', '-'])
                    || line == "@@"
                    || line.starts_with("@@ ")
                    || line == "*** End of File"
            }
            _ => false,
        } {
            return None;
        }
        can_move = false;
    }
    (!paths.is_empty()).then_some(paths)
}

fn writes_protected(
    paths: &ProtectedPaths,
    kind: usize,
    patch: bool,
    request: &Request,
    cwd: &Path,
) -> bool {
    let matches = |raw: &str, dir: &Path, ancestor| paths.matches(kind, raw, dir, ancestor);
    if patch {
        return request
            .input
            .as_str()
            .or_else(|| field(&request.input, "command"))
            .and_then(patch_paths)
            .is_some_and(|targets| targets.into_iter().any(|path| matches(path, cwd, false)));
    }
    ["file_path", "notebook_path", "TargetFile", "Path", "path"]
        .into_iter()
        .filter_map(|name| field(&request.input, name))
        .any(|path| matches(path, cwd, true))
}

fn memory_only_edit(request: &Request, patch: bool, home: &Path, cwd: &Path) -> bool {
    let root = home.join(".claude/projects");
    let root = resolve_links(&root).unwrap_or_else(|| lexical(&root));
    let is_memory = |raw: &str| {
        let file = cwd.join(raw);
        let file = resolve_links(&file).unwrap_or_else(|| lexical(&file));
        file.strip_prefix(&root).is_ok_and(|relative| {
            let mut parts = relative.components();
            matches!(parts.next(), Some(Component::Normal(_)))
                && parts
                    .next()
                    .is_some_and(|part| part.as_os_str() == "memory")
                && parts.next().is_some()
        })
    };
    if patch {
        return request
            .input
            .as_str()
            .or_else(|| field(&request.input, "command"))
            .and_then(patch_paths)
            .is_some_and(|paths| paths.into_iter().all(is_memory));
    }
    ["file_path", "notebook_path", "TargetFile"]
        .into_iter()
        .find_map(|key| field(&request.input, key))
        .is_some_and(is_memory)
}

struct ProtectedPaths {
    home: PathBuf,
    paths: [Vec<PathBuf>; 4],
    #[cfg(unix)]
    secrets: Vec<PathBuf>,
}

impl ProtectedPaths {
    fn new(context: &Context<'_>, cwd: &Path) -> Self {
        let installed_suffix = Path::new(".local/state/agent-workbench/workers.json");
        let selected_home = context
            .policy
            .file
            .as_ref()
            .filter(|file| file.ends_with(installed_suffix))
            .and_then(|file| file.ancestors().nth(4))
            .unwrap_or(context.home);
        let installed = selected_home.join(".local/state/agent-workbench");
        let skills = selected_home.join(".agents/skills");
        let config = selected_home.join(".config/agent-workbench");
        let xdg = env_path("XDG_CONFIG_HOME")
            .filter(|path| path.is_absolute())
            .map(|root| root.join("agent-workbench"));
        let codex = env_path("CODEX_HOME").unwrap_or_else(|| selected_home.join(".codex"));
        let claude = env_path("CLAUDE_CONFIG_DIR").unwrap_or_else(|| selected_home.join(".claude"));
        let github = env_path("GH_CONFIG_DIR").unwrap_or_else(|| selected_home.join(".config/gh"));
        let t3 = env_path("T3CODE_HOME").unwrap_or_else(|| selected_home.join(".t3"));
        let awb = env_path("AWB_HOME").unwrap_or_else(|| selected_home.join(".awb"));
        let mut exceptions = vec![
            config.join("exceptions.yml"),
            installed.join("exception-claims"),
            context.state.join("exception-claims"),
        ];
        for key in ["XDG_STATE_HOME", "AGENT_WORKBENCH_STATE_HOME"] {
            if let Some(base) = env_path(key).filter(|workspace| workspace.is_absolute()) {
                exceptions.push(base.join("agent-workbench/exception-claims"));
            }
        }
        let mut jobs = vec![
            installed.join("workers.json"),
            installed.join("one-shot-claims"),
            skills.join("orchestrate-harnesses/config.yml"),
            skills.join("orchestrate-harnesses/workers.yml"),
            config.join("operator.json"),
            config.join("workers.yml"),
        ];
        if let Some(workers) = &context.policy.file {
            jobs.push(workers.clone());
        }
        let mut secrets = vec![
            installed.join("upgrade"),
            config.join("share.json"),
            github.join("hosts.yml"),
            codex.join("auth.json"),
            claude.join(".credentials.json"),
            selected_home.join(".ssh"),
            selected_home.join(".aws/credentials"),
        ];
        secrets.extend(decision_credentials(selected_home));
        let mut trusted = vec![
            codex.join("hooks.json"),
            codex.join("config.toml"),
            claude.join("settings.json"),
            claude.join("agents"),
            t3.join("userdata/statev2.sqlite"),
            t3.join("userdata/statev2.sqlite-wal"),
            t3.join("userdata/statev2.sqlite-shm"),
            t3.join("userdata/statev2.sqlite-journal"),
            t3.join("userdata/environment-id"),
            awb.join("config.yml"),
            selected_home.join(".agents/.skill-lock.json"),
            skills.join("orchestrate-harnesses/scripts"),
            skills.join("workbench-setup/scripts"),
        ];
        trusted.extend(runtime_paths::protected(Some(selected_home)));
        trusted.extend(WORKSPACE_CONFIG.iter().map(|name| cwd.join(name)));
        if cwd != context.cwd {
            trusted.extend(WORKSPACE_CONFIG.iter().map(|name| context.cwd.join(name)));
        }
        if let Some(xdg) = xdg {
            exceptions.push(xdg.join("exceptions.yml"));
            secrets.push(xdg.join("share.json"));
            if selected_home == context.home {
                jobs.push(xdg.join("workers.yml"));
            }
        }
        for name in [
            "codex-managers.json",
            "antigravity-managers.json",
            "manager-turns",
            "wbmsg",
            "workers.json",
            "one-shot-claims",
            "identity-mode.json",
            "upgrade",
            "rust-install.json",
            "rust-install.pending.json",
            "rust-install.lock",
            "state.json",
            "state.pre-native.json",
            "roster-shadow.jsonl",
            "roster-shadow.jsonl.lock",
        ] {
            trusted.extend([installed.join(name), context.state.join(name)]);
        }
        let personal_names = [
            "config.yml",
            "config.d",
            "workers.yml",
            "workers.d",
            "automations.yml",
            "automations.d",
        ];
        if let Some(personal) = context
            .policy
            .load()
            .and_then(|value| value.get("personalPolicyPaths"))
            .and_then(Value::as_array)
            .filter(|paths| {
                paths
                    .iter()
                    .all(|p| p.as_str().is_some_and(|p| Path::new(p).is_absolute()))
            })
        {
            for entry in personal.iter().filter_map(Value::as_str).map(Path::new) {
                jobs.push(entry.to_path_buf());
                if let Some(root) = entry.parent().filter(|_| {
                    entry
                        .file_name()
                        .and_then(|f| f.to_str())
                        .is_some_and(|f| personal_names.contains(&f))
                }) {
                    jobs.extend(personal_names.iter().map(|name| root.join(name)));
                }
            }
        } else if let Ok(dirs) = fs::read_dir(skills) {
            for entry in dirs.flatten() {
                if entry
                    .file_type()
                    .is_ok_and(|kind| kind.is_dir() || kind.is_symlink())
                {
                    jobs.extend(personal_names.iter().map(|name| entry.path().join(name)));
                }
            }
        }
        trusted.extend(secrets.iter().cloned());
        let paths = [exceptions, jobs, trusted, secrets.clone()].map(|entries| {
            let mut all: Vec<_> = entries
                .into_iter()
                .flat_map(|path| path_variants(&path))
                .collect();
            all.sort_unstable();
            all.dedup();
            all
        });
        Self {
            home: context.home.to_owned(),
            paths,
            #[cfg(unix)]
            secrets,
        }
    }

    fn matches(&self, kind: usize, raw: &str, cwd: &Path, ancestor: bool) -> bool {
        if raw.is_empty() || raw.contains('\0') {
            return false;
        }
        let path = self.path(raw, cwd);
        path_variants(&path).any(|target| {
            self.paths[kind].iter().any(|entry| {
                target.starts_with(entry)
                    || (ancestor && entry.starts_with(&target))
                    || target
                        .to_str()
                        .filter(|path| path.contains(['*', '?', '[', '{']))
                        .is_some_and(|pattern| {
                            entry
                                .ancestors()
                                .take(if ancestor { usize::MAX } else { 1 })
                                .filter_map(Path::to_str)
                                .any(|candidate| matches_glob(pattern, candidate))
                        })
            })
        })
    }

    fn path(&self, raw: &str, cwd: &Path) -> PathBuf {
        ["~", "$HOME", "${HOME}"]
            .into_iter()
            .find_map(|prefix| {
                let tail = raw.strip_prefix(prefix)?;
                if tail.is_empty() {
                    Some(self.home.clone())
                } else {
                    tail.strip_prefix('/')
                        .or_else(|| {
                            if cfg!(windows) {
                                tail.strip_prefix('\\')
                            } else {
                                None
                            }
                        })
                        .map(|tail| self.home.join(tail))
                }
            })
            .unwrap_or_else(|| cwd.join(raw))
    }
}

pub(crate) fn lexical(path: &Path) -> PathBuf {
    let mut resolved = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if resolved.file_name().is_some_and(|name| name != "..") {
                    resolved.pop();
                } else if !resolved.has_root() {
                    resolved.push(part.as_os_str());
                }
            }
            _ => resolved.push(part.as_os_str()),
        }
    }
    resolved
}

fn path_variants(path: &Path) -> impl Iterator<Item = PathBuf> {
    let initial = lexical(path);
    let resolution = resolve_links(path);
    [Some(initial), resolution]
        .into_iter()
        .flatten()
        .map(|path| runtime_paths::path_key(&path))
}

// Preserve the kernel's ordering of symlink resolution and "..", including
// links to prospective files. canonicalize alone cannot resolve those paths.
fn resolve_links(path: &Path) -> Option<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        env::current_dir().ok()?.join(path)
    };
    let initial = if cfg!(windows) {
        lexical(&absolute)
    } else {
        absolute
    };
    let mut pending: VecDeque<_> = initial
        .components()
        .map(|part| part.as_os_str().to_owned())
        .collect();
    let mut resolved = PathBuf::new();
    let mut links = 0;
    while let Some(part) = pending.pop_front() {
        if part == "." {
            continue;
        }
        if part == ".." {
            resolved.pop();
            continue;
        }
        resolved.push(&part);
        match fs::symlink_metadata(&resolved) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                links += 1;
                if links > 40 {
                    return None;
                }
                let target = fs::read_link(&resolved).ok()?;
                if target.is_absolute() {
                    resolved.clear();
                } else {
                    resolved.pop();
                }
                let mut next: VecDeque<_> = target
                    .components()
                    .map(|part| part.as_os_str().to_owned())
                    .collect();
                next.append(&mut pending);
                pending = next;
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    Some(resolved)
}

fn matches_glob(pattern: &str, path: &str) -> bool {
    // Brace alternatives are finite and checked against the protected names,
    // without listing directories or expanding the request's shell.
    if let Some(open) = pattern.find('{') {
        if let Some(close) = pattern[open + 1..].find('}').map(|close| open + 1 + close) {
            let choices = &pattern[open + 1..close];
            if choices.contains(',') && !pattern[close + 1..].contains('{') {
                return choices.split(',').any(|choice| {
                    let alternative =
                        format!("{}{choice}{}", &pattern[..open], &pattern[close + 1..]);
                    simple_glob(&alternative, path)
                });
            }
        }
    }
    simple_glob(pattern, path)
}

fn simple_glob(pattern: &str, path: &str) -> bool {
    #[cfg(unix)]
    {
        if pattern.contains("**") {
            return globstar(pattern, path);
        }
        let (Ok(pattern), Ok(path)) = (
            std::ffi::CString::new(pattern),
            std::ffi::CString::new(path),
        ) else {
            return false;
        };
        // Both strings are NUL terminated and remain alive for the call.
        unsafe {
            libc::fnmatch(
                pattern.as_ptr(),
                path.as_ptr(),
                libc::FNM_PATHNAME | libc::FNM_PERIOD,
            ) == 0
        }
    }
    #[cfg(not(unix))]
    {
        globstar(pattern, path)
    }
}

fn globstar(pattern: &str, path: &str) -> bool {
    let pattern = pattern.as_bytes();
    let path = path.as_bytes();
    let mut previous = vec![false; path.len() + 1];
    previous[0] = true;
    for (index, &token) in pattern.iter().enumerate() {
        let recursive = token == b'*'
            && (pattern.get(index + 1) == Some(&b'*') || index > 0 && pattern[index - 1] == b'*');
        let mut current = vec![false; path.len() + 1];
        current[0] = token == b'*' && previous[0];
        for (position, &c) in path.iter().enumerate() {
            let separator = c == b'/' || (cfg!(windows) && c == b'\\');
            let hidden = c == b'.'
                && (position == 0
                    || path[position - 1] == b'/'
                    || cfg!(windows) && path[position - 1] == b'\\');
            current[position + 1] = match token {
                b'*' => {
                    previous[position + 1]
                        || ((recursive || !separator) && !hidden && current[position])
                }
                b'?' => !separator && !hidden && previous[position],
                _ => {
                    (token == c || cfg!(windows) && token == b'/' && c == b'\\')
                        && previous[position]
                }
            };
        }
        previous = current;
    }
    previous[path.len()]
}

const READ_ONLY_STAMP: &str = "This Worker is read-only: no file writes or edits (including write_file and edit_file), commits, pushes, PRs, or other state changes. Do not use heredocs, python3 or node scripts, git fetch, or shell redirections. Use native read tools or simple read-only commands. Return drafted text or reports in your reply without writing them to disk.";

fn prepare_input(context: &Context<'_>, request: &Request) -> Option<Value> {
    if context.harness == Harness::Copilot {
        return None;
    }
    let route = t3_route(&request.tool);
    if route != "delegate_task" && !(context.harness == Harness::Codex && route == "spawn_agent") {
        return None;
    }
    let mut updated = request.input.as_object()?.clone();
    let config = context.policy.profile(context.cwd).unwrap_or(&Value::Null);
    let empty = Map::new();
    let tiers = config
        .get("tiers")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let preferred_effort = |tier: &Value| {
        let effort = field(tier, "effort")?;
        (tier["harness"] == "codex"
            && matches!(
                effort,
                "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
            ))
        .then(|| Value::String(effort.to_owned()))
    };
    if route == "spawn_agent" {
        let model = updated.get("model").and_then(Value::as_str)?;
        let tier = match_tier(tiers, model, None)?;
        if updated.get("reasoning_effort").is_none_or(Value::is_null) {
            updated.insert("reasoning_effort".into(), preferred_effort(tier)?);
        }
    } else {
        let mut target = updated
            .get("target")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let provider = target
            .get("providerInstanceId")
            .or_else(|| target.get("driverKind"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        if target
            .get("model")
            .and_then(Value::as_str)
            .is_none_or(|model| model.trim().is_empty())
        {
            let tier = config["ladder"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|row| row["approval"] != "required" && row["level"] != "L3")
                .flat_map(|row| row["tiers"].as_array().into_iter().flatten())
                .filter_map(|name| tiers.get(name.as_str()?))
                .find(|tier| {
                    tier["opt_in"] != true
                        && tier["access"] != "read-only"
                        && field(tier, "provider").map_or_else(
                            || {
                                field(tier, "harness")
                                    == Some(provider.as_deref().unwrap_or(context.harness.name()))
                            },
                            |value| Some(value) == provider.as_deref(),
                        )
                });
            if let Some(model) = tier
                .and_then(|tier| tier.get("model"))
                .filter(|model| model.is_string())
            {
                target.insert("model".into(), model.clone());
            }
        }
        let tier = target
            .get("model")
            .and_then(Value::as_str)
            .and_then(|model| match_tier(tiers, model, provider.as_deref()));
        if let Some(effort) = tier.and_then(preferred_effort).filter(|_| {
            provider.as_deref() == Some("codex")
                || target.get("driverKind").and_then(Value::as_str) == Some("codex")
                || provider.is_none() && context.harness == Harness::Codex
        }) {
            match target.get_mut("options") {
                Some(Value::Object(options))
                    if options.get("reasoningEffort").is_none_or(Value::is_null) =>
                {
                    options.insert("reasoningEffort".into(), effort);
                }
                Some(Value::Array(options))
                    if !options.iter().any(|option| {
                        option["id"] == "reasoningEffort" && !option["value"].is_null()
                    }) =>
                {
                    options.push(json!({"id": "reasoningEffort", "value": effort}));
                }
                None | Some(Value::Null) => {
                    target.insert("options".into(), json!({"reasoningEffort": effort}));
                }
                _ => {}
            }
        }
        if !target.is_empty() {
            updated.insert("target".into(), Value::Object(target));
        }
        let mut stamps = Vec::new();
        if tier.is_some_and(|tier| tier["access"] == "read-only") {
            stamps.push(READ_ONLY_STAMP);
        }
        if let Some(stamp) = tier
            .and_then(|tier| field(tier, "stamp"))
            .filter(|stamp| !stamp.is_empty())
        {
            stamps.push(stamp);
        }
        if context.harness == Harness::Antigravity || !stamps.is_empty() {
            let task = updated
                .get("task")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let existing = task
                .split_inclusive('\n')
                .scan(0, |offset, line| {
                    let start = *offset;
                    *offset += line.len();
                    Some((start, line))
                })
                .find(|(_, line)| line.trim_end_matches(['\r', '\n']) == "Role: Worker");
            let mut stamped = if existing.is_some() {
                task.to_owned()
            } else {
                format!("Role: Worker\n{task}")
            };
            if !stamps.is_empty() {
                let start = existing.map_or(0, |(start, _)| start);
                let header = format!("Role: Worker\n{}", stamps.join("\n"));
                let rest = &stamped[start..];
                if !rest
                    .strip_prefix(&header)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('\n'))
                {
                    stamped.replace_range(start..start + "Role: Worker".len(), &header);
                }
            }
            if stamped != task {
                updated.insert("task".into(), Value::String(stamped));
            }
        }
    }
    let updated = Value::Object(updated);
    (updated != request.input).then_some(updated)
}

fn match_tier<'a>(
    tiers: &'a Map<String, Value>,
    model: &str,
    provider: Option<&str>,
) -> Option<&'a Value> {
    if let Some(provider) = provider {
        let mut candidates = tiers
            .values()
            .filter(|tier| field(tier, "provider") == Some(provider))
            .peekable();
        if candidates.peek().is_some() {
            return candidates.find(|tier| field(tier, "model") == Some(model));
        }
    }
    let model = model.split_once('[').map_or(model, |(name, _)| name);
    let short = model.rsplit('/').next().unwrap_or(model);
    tiers.iter().find_map(|(name, tier)| {
        (field(tier, "provider").is_none()
            && (name == model
                || ["model", "claude_route"].into_iter().any(|key| {
                    field(tier, key).is_some_and(|value| value == model || value == short)
                })))
        .then_some(tier)
    })
}

fn observed_event(context: &Context<'_>, kind: &str, audit: &mut Audit) -> Option<Value> {
    if interrupted(context) {
        return None;
    }
    let request = context.harness.request(context.event).ok().flatten();
    let empty = Value::Null;
    let (tool, input) = request.as_ref().map_or(("", &empty), |request| {
        (request.tool.as_str(), &request.input)
    });
    let completed_event = if kind == "Stop"
        && context
            .event
            .get("last_assistant_message")
            .and_then(Value::as_str)
            .is_none()
    {
        context
            .event
            .get("transcript_path")
            .and_then(Value::as_str)
            .and_then(|path| transcript_tail(Path::new(path)))
            .and_then(|tail| {
                tail.iter()
                    .rev()
                    .filter(|entry| entry["type"] == "assistant")
                    .find_map(|entry| {
                        let message: String = entry["message"]["content"]
                            .as_array()?
                            .iter()
                            .filter(|block| block["type"] == "text")
                            .filter_map(|block| field(block, "text"))
                            .collect();
                        (!message.is_empty()).then_some(message)
                    })
            })
            .map(|message| {
                let mut event = context.event.clone();
                event.insert("last_assistant_message".into(), json!(message));
                event
            })
    } else {
        None
    };
    let _ = context.policy.load();
    let inspection = identity::inspect_pretool(
        context.harness.name(),
        completed_event.as_ref().unwrap_or(context.event),
        tool,
        input,
        identity::Location {
            home: context.home,
            state: context.state,
            cwd: context.cwd,
            workers: context.policy.file.as_deref(),
        },
    );
    audit.project(inspection.projection);
    let findings = inspection.findings;
    let mut result = Evaluation::default();
    result.record(&findings, audit);
    if kind == "Stop" {
        return findings
            .iter()
            .any(|(rule, _, _)| *rule == "wb-msg-footer")
            .then(|| json!({"systemMessage": STOP_WARNING}));
    }
    if kind == "UserPromptSubmit"
        && context.harness == Harness::Claude
        && context.event.get("agent_id").is_none_or(Value::is_null)
    {
        if let Some(policy) = context
            .policy
            .load()
            .map(|bundle| &bundle["base"]["policy"])
        {
            let thread = env::var("T3CODE_THREAD_ID").ok();
            let chief = &policy["chief_pm"];
            let nonblank =
                |value: &&str| !value.is_empty() && !value.chars().any(char::is_whitespace);
            if policy["prompt_triage"] == true
                && thread
                    .as_deref()
                    .filter(nonblank)
                    .zip(field(chief, "thread"))
                    .is_some_and(|(thread, chief)| thread == chief)
                && field(chief, "environment").is_some_and(|environment| nonblank(&environment))
            {
                let prompt = context.event.get("prompt").and_then(Value::as_str);
                return Some(additional_context(
                    kind,
                    &audit::prompt_triage(context.state, prompt),
                ));
            }
        }
    }
    if kind == "PostToolUse" && matches!(tool, "Agent" | "Task") {
        if let Some(message) = post_worker_model(context) {
            audit.advisory("inherited-model", "monitored", None);
            return Some(additional_context(kind, &message));
        }
    } else if kind == "PostToolUse" && t3_route(tool) == "t3_thread_send" {
        if let Some(id) =
            field(input, "message").and_then(|message| sent_message_id(context.home, message))
        {
            return Some(additional_context(kind, &id));
        }
    }
    (!result.warnings.is_empty()).then(|| additional_context(kind, &result.warnings.join(" ")))
}

fn post_worker_model(context: &Context<'_>) -> Option<String> {
    let response = context.event.get("tool_response")?;
    let status = field(response, "status")?;
    let (agent, actual, transcript) = match status {
        "async_launched" => (
            field(context.event.get("tool_input")?, "subagent_type")?,
            model_label(field(response, "resolvedModel")?),
            None,
        ),
        "completed" => {
            let id = field(response, "agentId").filter(|id| {
                id.bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            })?;
            let transcript = context.event.get("transcript_path")?.as_str()?;
            let directory = transcript.strip_suffix(".jsonl").unwrap_or(transcript);
            (
                field(response, "agentType")?,
                field(response, "resolvedModel").and_then(model_label),
                Some(
                    Path::new(directory)
                        .join("subagents")
                        .join(format!("agent-{id}.jsonl")),
                ),
            )
        }
        _ => return None,
    };
    let tier = context
        .policy
        .profile(context.cwd)?
        .get("tiers")?
        .get(agent)?;
    if field(tier, "provider").is_some() {
        return None;
    }
    let configured = model_label(field(
        tier,
        if tier["harness"] == "codex" {
            "claude_route"
        } else {
            "model"
        },
    )?)?;
    let alias = matches!(configured, "haiku" | "sonnet" | "opus" | "fable");
    let override_model = alias
        .then(|| {
            env::var(format!(
                "ANTHROPIC_DEFAULT_{}_MODEL",
                configured.to_ascii_uppercase()
            ))
            .ok()
        })
        .flatten();
    let expected = if alias {
        override_model
            .as_deref()
            .map(str::trim)
            .and_then(model_label)
    } else {
        Some(configured)
    };
    if status == "async_launched" {
        let actual = actual?;
        return match expected {
            Some(expected) if expected != actual => Some(format!("The {agent} Worker expected {expected} but launched with resolved model {actual}; report the resolved model.")),
            None => Some(format!("The {agent} Worker launched with resolved model {actual}.")),
            _ => None,
        };
    }
    let tail = transcript_tail(&transcript?)?;
    let models: Vec<_> = tail
        .iter()
        .filter_map(|entry| {
            (entry["type"] == "assistant")
                .then(|| field(&entry["message"], "model").and_then(model_label))
                .flatten()
        })
        .collect();
    let mut reported = Vec::new();
    for model in actual.into_iter().chain(models.iter().copied()) {
        if !reported.contains(&model) {
            reported.push(model);
        }
    }
    let normalize_model = |model: &str| {
        let model = model.strip_suffix("[1m]").unwrap_or(model);
        let model = model.rsplit('/').next().unwrap_or(model);
        model.strip_prefix("auto-").unwrap_or(model).to_owned()
    };
    match expected {
        None if !reported.is_empty() => Some(format!(
            "The {agent} Worker reported model(s) {}.",
            reported.join(", ")
        )),
        Some(expected)
            if actual != Some(expected)
                || models
                    .iter()
                    .any(|model| normalize_model(model) != normalize_model(expected)) =>
        {
            let reported = if reported.is_empty() {
                "unknown requested model".to_owned()
            } else {
                reported.join(", ")
            };
            Some(format!("The {agent} Worker expected {expected} but ran on {reported}; report the real model."))
        }
        _ => None,
    }
}

fn transcript_tail(path: &Path) -> Option<Vec<Value>> {
    const LIMIT: u64 = 256 * 1024;
    let mut file = audit::open_metadata(path).ok()?;
    let length = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(LIMIT)))
        .ok()?;
    let mut bytes = Vec::new();
    file.take(LIMIT).read_to_end(&mut bytes).ok()?;
    Some(
        bytes
            .split(|byte| *byte == b'\n' || *byte == b'\r')
            .filter_map(|line| serde_json::from_slice(line).ok())
            .collect(),
    )
}

fn model_label(value: &str) -> Option<&str> {
    (!value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_./[]".contains(&byte)))
    .then_some(value)
}

fn sent_message_id(home: &Path, message: &str) -> Option<String> {
    let footer = message
        .trim_end()
        .lines()
        .last()?
        .strip_prefix("-- WB_MSG ")?;
    let thread = env::var("T3CODE_THREAD_ID").ok()?;
    let thread = thread.trim();
    let from = format!("{}/{}", audit::environment_id(home)?, thread);
    let mut sender = None;
    let mut sent = None;
    let mut id = None;
    for field in footer.split_whitespace() {
        let Some((name, value)) = field.split_once('=') else {
            continue;
        };
        let slot = match name {
            "from" => &mut sender,
            "sent" => &mut sent,
            "id" => &mut id,
            _ => continue,
        };
        if slot.replace(value).is_some() {
            return None;
        }
    }
    let timestamp = sent?.as_bytes();
    if sender? != from
        || timestamp.len() != 17
        || !timestamp
            .iter()
            .enumerate()
            .all(|(index, byte)| match index {
                4 | 7 => *byte == b'-',
                10 => *byte == b'T',
                13 => *byte == b':',
                16 => *byte == b'Z',
                _ => byte.is_ascii_digit(),
            })
    {
        return None;
    }
    let prefix = thread.get(thread.len().saturating_sub(8)..)?;
    let id = id?;
    let ordinal = id.strip_prefix(prefix)?.strip_prefix(':')?;
    (!ordinal.starts_with('0')
        && !ordinal.is_empty()
        && ordinal.bytes().all(|byte| byte.is_ascii_digit()))
    .then(|| id.to_owned())
}
