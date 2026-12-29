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
pub use identity::{decision_credentials, local_one_shot_worker, LocalOneShotWorker};
pub use resources::workspace::WORKSPACE_CONFIG;
pub use workspace::execute_workspace;

use audit::{env_path, home, metadata_prefix, state_directory, Audit};
use policy::{
    builtins::{self, AuditKind, Check},
    engine::{self, Effect, Finding},
};
use protocol::{additional_context, route as t3_route, Children, Harness, Request};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use shell::admission;
use std::{
    cell::{LazyCell, OnceCell},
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
    let process_cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let workers = (harness != Harness::Copilot).then(|| {
        hook_argument(args, "--workers").map_or_else(|| state.join("workers.json"), PathBuf::from)
    });
    let policy = Policy::new(workers, &process_cwd);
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
        if policy.requires_verified_event() {
            audit.rule(Check::ConfiguredRule.rule().id, "hard", "block", None);
            audit.finish(&state, "block", policy.revision());
            return emit(&harness.deny("Could not read the event for enforced configured policy."));
        }
        audit.finish(&state, "error", None);
        return if harness == Harness::Copilot {
            copilot_error()
        } else {
            0
        };
    };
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
                    request.as_ref().is_some_and(Request::t3_wrapper),
                );
                let mut decision = HookEffects::default();
                let has_request = request.is_some();
                if !has_request && policy.requires_verified_event() {
                    decision.observe(
                        Check::ConfiguredRule,
                        "Could not identify the requested tool.",
                    );
                }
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
                    .filter(|_| !decision.rejects())
                {
                    let checked = match (&request, &updated) {
                        (Some(request), None) => {
                            guard.check(harness, request, workspace, &event, &home, &state)
                        }
                        _ => Err("Could not verify the declarative guard tool request.".into()),
                    };
                    if let Err(reason) = checked {
                        decision.observe(Check::DeclarativeGuard, &reason);
                    }
                }
                if !decision.rejects()
                    && !decision.protocol_error
                    && !decision.required.is_empty()
                    && audit
                        .required_failover(&state, &decision.required, policy.revision())
                        .is_err()
                {
                    decision.observe(Check::ChiefRoutingFailover, FAILOVER_RECEIPT_ERROR);
                }
                if updated.is_some() {
                    let check = if context.harness == Harness::Copilot {
                        Check::UnsupportedRewrite
                    } else {
                        Check::HookInput
                    };
                    decision.observe(check, check.rule().description);
                }
                let finding = decision.resolve();
                if matches!(finding.effect, Effect::Deny | Effect::Ask) {
                    let rule = if finding.source == Check::OperatorParse.rule().id {
                        Check::OperatorCommand.rule().id
                    } else {
                        finding.source.as_str()
                    };
                    let reason = finding.reason;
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
                } else if finding.effect == Effect::Rewrite {
                    // A rewrite finding is recorded only for the composed request payload.
                    let updated = updated.expect("rewrite has an updated request");
                    let request = request.expect("rewrite has an original request");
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

    fn requires_verified_event(&self) -> bool {
        let Some(file) = &self.file else {
            return false;
        };
        let Some(bundle) = self.load() else {
            // Only a genuinely absent bundle has the unconfigured default.
            return !matches!(file.symlink_metadata(), Err(err) if err.kind() == io::ErrorKind::NotFound);
        };
        let policy = &bundle["base"]["policy"];
        !policy.is_object()
            || policy
                .get("rule_mode")
                .is_some_and(|mode| mode != "preview")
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

impl Context<'_> {
    fn protected_files(&self) -> ProtectedFiles {
        let ambient = shell::home();
        ProtectedFiles::new(
            Some(self.home),
            ambient.as_deref(),
            Some(self.state),
            self.policy.file.as_deref(),
            self.policy.load(),
        )
    }
}

#[derive(Default)]
struct HookEffects {
    findings: Vec<Finding>,
    enrolment_hint: Option<String>,
    warnings: Vec<String>,
    visited: usize,
    protocol_error: bool,
    role: Option<&'static str>,
    required: Vec<(Value, Option<String>)>,
}

impl HookEffects {
    fn observe(&mut self, check: Check, reason: &str) {
        self.findings.push(check.finding(reason));
    }

    fn resolve(&self) -> Finding {
        engine::resolve(Effect::Allow, &self.findings)
    }

    fn rejects(&self) -> bool {
        matches!(self.resolve().effect, Effect::Deny | Effect::Ask)
    }

    fn record(&mut self, signals: &[(Check, impl AsRef<str>)], audit: &mut Audit) {
        for &(check, ref reason) in signals {
            let reason = reason.as_ref();
            let rule = check.rule();
            self.observe(check, reason);
            match rule.audit {
                AuditKind::AdvisoryDefault => audit.advisory(rule.id, "default", None),
                AuditKind::AdvisoryMonitored => audit.advisory(rule.id, "monitored", None),
                AuditKind::Error => audit.rule(rule.id, "hard", "error", None),
                AuditKind::Block | AuditKind::Rewrite => {}
            }
            if rule.effect == Effect::Warn
                && !reason.is_empty()
                && !self.warnings.iter().any(|warning| warning == reason)
            {
                self.warnings.push(reason.to_owned());
            }
        }
    }
}

fn inspect_request(
    context: &Context<'_>,
    request: &Request,
    audit: &mut Audit,
    result: &mut HookEffects,
    parent_cwd: &Path,
    depth: usize,
) -> Option<Value> {
    result.visited += 1;
    if depth > 12 || result.visited > 256 {
        return ambiguous(result, audit);
    }
    let cwd = request.cwd(parent_cwd);
    let location = || identity::Location {
        home: context.home,
        state: context.state,
        cwd: &cwd,
        workers: context.policy.file.as_deref(),
    };
    let commands = request.commands(context.harness);
    let edit = edit_tool(context.harness, &request.tool);
    let patch = context.harness == Harness::Codex && request.tool == "apply_patch";
    let children = match request.children() {
        Ok(children) => children,
        Err(()) => return ambiguous(result, audit),
    };
    if (!commands.is_empty()
        || edit
        || patch
        || builtins::protected_operation(t3_route(&request.tool), &request.input))
        && interrupted(context)
    {
        result.observe(Check::WorkerConfig, JOURNAL_REASON);
        return None;
    }

    let dialect = shell_dialect(context.harness, request);
    let mut shell_findings = Vec::new();
    let mut parsed_commands = Vec::new();
    let files = LazyCell::new(|| context.protected_files());
    for command in &commands {
        let (findings, parsed) = shell::inspect_with_files(command, &cwd, &|| &*files, dialect);
        shell_findings.extend(findings);
        parsed_commands.push(parsed);
    }
    shell_findings.retain(|(check, _)| {
        check.enabled_for_shell(context.harness.name())
            && (*check != Check::GithubPolling
                || context.policy.load().is_none_or(|bundle| {
                    builtins::github_polling_enabled(&bundle["base"]["policy"])
                }))
    });

    // Operator parse failures and mutations precede other checks on this invocation.
    if let Some(&finding) = shell_findings
        .iter()
        .filter(|(check, _)| check.operator_priority().is_some())
        .min_by_key(|(check, _)| check.operator_priority())
    {
        result.record(&[finding], audit);
        result.record(
            &shell_findings
                .iter()
                .copied()
                .filter(|(check, _)| {
                    check.rule().effect == Effect::Warn && *check != Check::PolicyError
                })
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
        let foreground = request
            .input
            .get("run_in_background")
            .is_none_or(|value| value.is_null() || value.as_bool() == Some(false))
            && request
                .input
                .get("Blocking")
                .is_none_or(|value| value.is_null() || value.as_bool() == Some(true));
        let literal_command = request.tool != "exec_command"
            || ["command", "cmd"].iter().all(|key| {
                request
                    .input
                    .get(*key)
                    .is_none_or(|value| value.is_null() || value.is_string())
            });
        let native_worker = ["agent_id", "agent_type"].iter().any(|key| {
            context
                .event
                .get(*key)
                .is_some_and(|value| !value.is_null())
        });
        let eligible = builtins::eligible_one_shot(
            depth == 0 && matches!(&children, Children::None),
            dialect == "posix",
            context.harness.name(),
            native_worker,
            foreground,
            literal_command,
        );
        if let Some(bundle) = context.policy.load().filter(|_| {
            eligible
                && id
                    .zip(context.admit)
                    .zip(context.policy.file.as_deref())
                    .is_some_and(|((id, admit), workers)| admit(id, context.home, workers))
        }) {
            let findings = identity::inspect_admitted_job(
                context.harness.name(),
                context.event,
                &request.tool,
                &request.input,
                location(),
                bundle,
            );
            result.record(&findings, audit);
            return None;
        }
        if shell_findings
            .iter()
            .any(|(check, _)| *check == Check::GithubPolling)
        {
            audit.advisory("github-polling", "monitored", None);
        }
        result.observe(Check::OneShotJob, admission::ONE_SHOT_REASON);
        return None;
    }

    if context.harness == Harness::Copilot
        && shell_findings.contains(&shell::POLICY_ERROR)
        && !shell_findings.iter().any(|(check, _)| check.denies())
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
        let inspect_identity = |as_schedule: bool| {
            let input = prepared.as_ref().unwrap_or(&request.input);
            let tool = &request.tool;
            let location = location();
            if as_schedule {
                identity::inspect_shell_schedule(
                    context.harness.name(),
                    context.event,
                    tool,
                    input,
                    location,
                )
            } else if !commands.is_empty() {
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
        let mut inspection = inspect_identity(automation);
        if automation && !host_job && !inspection.findings.iter().any(|(check, _)| check.denies()) {
            let schedule = inspection
                .findings
                .into_iter()
                .filter(|(check, _)| *check == Check::ScheduleAuthority);
            inspection = inspect_identity(false);
            inspection.findings.extend(schedule);
        }
        result.role.get_or_insert(inspection.role);
        result.enrolment_hint = inspection.enrolment_hint;
        audit.project(inspection.projection);
        // Preserve the caller-specific denial before applying the generic write guard.
        for &(check, ref reason) in &inspection.findings {
            if check == Check::ReadOnlyWorker {
                result.observe(check, reason.as_ref());
            }
        }
        let share_help = default_shell && only_command.is_some_and(admission::share_help);
        let has_share = !share_help && parsed_commands.iter().any(|command| command.share);
        if has_share {
            if inspection.read_only {
                result.observe(Check::ReadOnlyWorker, "Read-only Workers cannot edit files or run shell commands that change files or state.");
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
                        if result.rejects() {
                            return None;
                        }
                    }
                } else {
                    result.record(
                        &[(Check::ManagerSharePath, admission::SHARE_COMMAND_REASON)],
                        audit,
                    );
                }
            }
        }
        if host_job && !inspection.read_only {
            result.record(&shell_findings, audit);
            result.observe(
                Check::HostJobAdmission,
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
            result.observe(Check::ReadOnlyWorker, "Read-only Workers cannot edit files or run shell commands that change files or state.");
        }
        // A hard shell denial ends the request before Manager write advice.
        if inspection.manager
            && shell_write
            && !has_share
            && !shell_findings.iter().any(|(check, _)| check.denies())
        {
            let allow_memory = context.harness == Harness::Claude && mutation_dialect == "posix";
            let needs_approval = |command: &&str| {
                mutates(command, allow_memory)
                    && !(command.split_whitespace().next() == Some("ostrom-goal")
                        && !command.contains(['\n', ';', '&', '|', '<', '>', '$', '`']))
            };
            if commands.first().is_some_and(&needs_approval) {
                if !inspection.work_approved {
                    result.record(&[(Check::ManagerShellWrite, "")], audit);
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
        if let Some(stamped) = builtins::stamp_worker_role(
            t3_route(&request.tool),
            inspection.manager,
            prepared.as_ref().unwrap_or(&request.input),
        ) {
            prepared = Some(stamped);
        }
        if automation {
            for (check, reason) in &mut inspection.findings {
                if *check == Check::WorkerAutomation {
                    *reason = "Only registered Managers can create, change, enable, or trigger schedules or persistent automation. Ask your Manager to schedule the work.".into();
                }
            }
        }
        inspection.findings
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
        for (kind, rule, reason) in WRITE_PROTECTIONS {
            if writes_protected(paths, kind, patch, request, &cwd) {
                result.observe(rule, reason);
                // A protected edit never reaches the routine Manager write rule.
                identity_findings.retain(|(check, _)| *check != Check::ManagerEdit);
                break;
            }
        }
    }
    result.record(&shell_findings, audit);
    result.record(&identity_findings, audit);

    match children {
        Children::None if !result.rejects() => prepared,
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

fn ambiguous(result: &mut HookEffects, audit: &mut Audit) -> Option<Value> {
    result.record(&[(Check::PolicyError, "")], audit);
    result.observe(
        Check::WorkerConfig,
        "Could not verify this protected action.",
    );
    None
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
    kind: PathClass,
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

const WORKERS_FILE: &str = "workers.json";
const PERSONAL_FILES: &[&str] = &[
    "config.yml",
    "config.d",
    "workers.yml",
    "workers.d",
    "automations.yml",
    "automations.d",
];

#[derive(Clone, Copy)]
enum PathClass {
    Exceptions,
    Jobs,
    Trusted,
    Credentials,
}

const WRITE_PROTECTIONS: [(PathClass, Check, &str); 3] = [
    (
        PathClass::Exceptions,
        Check::ExceptionState,
        "Agent tools cannot change the AWB exception configuration or claims.",
    ),
    (
        PathClass::Jobs,
        Check::OneShotState,
        "Agent tools cannot change the installed one-shot job policy, registry, or claims.",
    ),
    (
        PathClass::Trusted,
        Check::ProtectedConfigWrite,
        "Agent tools cannot change installed credentials, grants, or trusted harness configuration.",
    ),
];

#[derive(Default)]
struct ProtectedFiles([Vec<PathBuf>; 4]);

fn workers_home(file: &Path) -> Option<&Path> {
    if file.file_name()? != WORKERS_FILE {
        return None;
    }
    file.parent()
        .filter(|state| state.ends_with(resources::protected::AWB_STATE))
        .and_then(|state| state.ancestors().nth(3))
}

impl ProtectedFiles {
    fn new(
        home: Option<&Path>,
        ambient: Option<&Path>,
        state: Option<&Path>,
        workers: Option<&Path>,
        personal: Option<&Value>,
    ) -> Self {
        use resources::protected::*;

        let policy_home = workers.and_then(workers_home).or(home).or(ambient);
        let mut profiles: Vec<_> = policy_home.into_iter().collect();
        for profile in [home, ambient].into_iter().flatten() {
            if !profiles.contains(&profile) {
                profiles.push(profile);
            }
        }
        let mut files = Self::default();
        files.add(PathClass::Trusted, runtime_paths::protected(policy_home));
        for &profile in &profiles {
            if Some(profile) != policy_home {
                files.add(PathClass::Trusted, runtime_paths::protected(Some(profile)));
            }
            let skills = profile.join(AGENTS).join("skills");
            let config = profile.join(AWB_CONFIG);
            files.add(PathClass::Credentials, credential_paths(profile));
            files.add(
                PathClass::Trusted,
                AGENT_SETTINGS.iter().map(|name| profile.join(name)),
            );
            for (settings, relative, key) in [
                (CODEX_SETTINGS, CODEX, "CODEX_HOME"),
                (CLAUDE_SETTINGS, CLAUDE, "CLAUDE_CONFIG_DIR"),
            ] {
                let root = configured_dir(profile, relative, key);
                files.add(
                    PathClass::Trusted,
                    settings.iter().flat_map(|name| {
                        [
                            profile.join(name),
                            root.join(Path::new(name).strip_prefix(relative).unwrap()),
                        ]
                    }),
                );
            }
            let t3 = configured_dir(profile, T3, "T3CODE_HOME");
            let awb = configured_dir(profile, AWB_HOME, "AWB_HOME");
            files.add(
                PathClass::Trusted,
                [
                    t3.join("userdata/statev2.sqlite"),
                    t3.join("userdata/statev2.sqlite-wal"),
                    t3.join("userdata/statev2.sqlite-shm"),
                    t3.join("userdata/statev2.sqlite-journal"),
                    t3.join("userdata/environment-id"),
                    profile.join(AWB_SETTINGS),
                    awb.join(Path::new(AWB_SETTINGS).file_name().unwrap()),
                    skills.join("orchestrate-harnesses/scripts"),
                    skills.join("workbench-setup/scripts"),
                ],
            );
            files.add(
                PathClass::Jobs,
                [
                    skills.join("orchestrate-harnesses/config.yml"),
                    skills.join("orchestrate-harnesses/workers.yml"),
                    config.join("operator.json"),
                    config.join("workers.yml"),
                ],
            );
            files.add(PathClass::Exceptions, [config.join("exceptions.yml")]);
            files.add_state(&profile.join(AWB_STATE));
        }
        if let Some(state) = state {
            files.add_state(state);
        }
        for home in [home, ambient].into_iter().flatten() {
            files.add_state(&state_directory(home));
        }
        for base in ["XDG_STATE_HOME", "AGENT_WORKBENCH_STATE_HOME"]
            .into_iter()
            .filter_map(env_path)
            .filter(|path| path.is_absolute())
        {
            files.add(
                PathClass::Exceptions,
                [base.join("agent-workbench/exception-claims")],
            );
        }
        if let Some(config) = env_path("XDG_CONFIG_HOME").filter(|path| path.is_absolute()) {
            let config = config.join("agent-workbench");
            files.add(PathClass::Exceptions, [config.join("exceptions.yml")]);
            if policy_home == home || policy_home == ambient {
                files.add(PathClass::Jobs, [config.join("workers.yml")]);
            }
        }
        files.add(PathClass::Jobs, workers.map(Path::to_owned));
        if let Some(paths) = personal
            .and_then(|value| value.get("personalPolicyPaths"))
            .and_then(Value::as_array)
            .filter(|paths| {
                paths
                    .iter()
                    .all(|p| p.as_str().is_some_and(|p| Path::new(p).is_absolute()))
            })
        {
            for entry in paths.iter().filter_map(Value::as_str).map(Path::new) {
                files.add(PathClass::Jobs, [entry.to_owned()]);
                if let Some(root) = entry.parent().filter(|_| {
                    entry
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| PERSONAL_FILES.contains(&name))
                }) {
                    files.add(
                        PathClass::Jobs,
                        PERSONAL_FILES.iter().map(|name| root.join(name)),
                    );
                }
            }
        } else {
            for profile in profiles {
                let skills = profile.join(AGENTS).join("skills");
                for entry in fs::read_dir(skills).into_iter().flatten().flatten() {
                    if entry
                        .file_type()
                        .is_ok_and(|kind| kind.is_dir() || kind.is_symlink())
                    {
                        let root = entry.path();
                        files.add(
                            PathClass::Jobs,
                            PERSONAL_FILES.iter().map(|name| root.join(name)),
                        );
                    }
                }
            }
        }
        let credentials = files.get(PathClass::Credentials).to_vec();
        files.add(PathClass::Trusted, credentials);
        for entries in &mut files.0 {
            entries.sort_unstable();
            entries.dedup();
        }
        files
    }

    fn add_state(&mut self, state: &Path) {
        self.add(PathClass::Exceptions, [state.join("exception-claims")]);
        self.add(
            PathClass::Jobs,
            [state.join(WORKERS_FILE), state.join("one-shot-claims")],
        );
        self.add(
            PathClass::Trusted,
            [
                "codex-managers.json",
                "antigravity-managers.json",
                "manager-turns",
                "wbmsg",
                "identity-mode.json",
                "rust-install.json",
                "rust-install.lock",
                "state.json",
                "state.pre-native.json",
                "roster-shadow.jsonl",
                "roster-shadow.jsonl.lock",
            ]
            .map(|name| state.join(name)),
        );
        self.add(PathClass::Credentials, state_credentials(state));
    }

    fn add(&mut self, class: PathClass, entries: impl IntoIterator<Item = PathBuf>) {
        self.0[class as usize].extend(entries);
    }

    fn get(&self, class: PathClass) -> &[PathBuf] {
        &self.0[class as usize]
    }

    fn add_workspace(&mut self, cwd: &Path) {
        self.add(
            PathClass::Trusted,
            resources::protected::workspace_paths().map(|name| cwd.join(name)),
        );
        self.add(
            PathClass::Credentials,
            resources::protected::WORKSPACE_CREDENTIALS
                .iter()
                .map(|name| cwd.join(name)),
        );
    }
}

fn configured_dir(home: &Path, relative: &str, key: &str) -> PathBuf {
    env_path(key).unwrap_or_else(|| home.join(relative))
}

fn state_credentials(state: &Path) -> [PathBuf; 2] {
    [
        state.join("upgrade"),
        state.join("rust-install.pending.json"),
    ]
}

fn credential_paths(home: &Path) -> Vec<PathBuf> {
    use resources::protected::*;

    let mut paths = decision_credentials(home);
    paths.extend([
        share_config_path(home),
        home.join(SSH),
        home.join(AWS_CREDENTIALS),
    ]);
    for (file, key) in [
        (CODEX_AUTH, "CODEX_HOME"),
        (CLAUDE_AUTH, "CLAUDE_CONFIG_DIR"),
        (GITHUB_AUTH, "GH_CONFIG_DIR"),
    ] {
        let name = Path::new(file).file_name().unwrap();
        paths.push(home.join(file));
        if let Some(root) = env_path(key) {
            paths.push(root.join(name));
        }
    }
    if let Some(config) = env_path("XDG_CONFIG_HOME").filter(|path| path.is_absolute()) {
        paths.push(config.join("agent-workbench").join(SHARE_CONFIG));
    }
    paths
}

/// The native share command reads its transfer credentials from this location.
pub fn share_config_path(home: &Path) -> PathBuf {
    use resources::protected::{AWB_CONFIG, SHARE_CONFIG};
    home.join(AWB_CONFIG).join(SHARE_CONFIG)
}

fn download_roots(home: &Path) -> Vec<PathBuf> {
    use resources::protected::*;

    let mut roots = vec![
        home.join(AGENTS),
        home.join(SSH),
        home.join(AWS),
        home.join(AWB_CONFIG),
        home.join(AWB_STATE),
        home.join(AWB_SETTINGS),
        state_directory(home),
        configured_dir(home, CODEX, "CODEX_HOME"),
        configured_dir(home, CLAUDE, "CLAUDE_CONFIG_DIR"),
        configured_dir(home, T3, "T3CODE_HOME").join("userdata"),
    ];
    if let Some(config) = env_path("XDG_CONFIG_HOME") {
        roots.push(config.join("agent-workbench"));
    }
    if let Some(awb) = env_path("AWB_HOME").filter(|dir| dir.is_absolute()) {
        roots.push(awb.join(Path::new(AWB_SETTINGS).file_name().unwrap()));
    }
    roots
}

fn listed_path(path: &Path, entries: &[PathBuf]) -> bool {
    let target: Vec<_> = path_variants(path).collect();
    entries.iter().any(|entry| {
        path_variants(entry).any(|entry| target.iter().any(|path| path.starts_with(&entry)))
    })
}

#[cfg(unix)]
fn credential_alias(stat: &fs::Metadata, entries: &[PathBuf]) -> bool {
    use std::os::unix::fs::MetadataExt;
    entries
        .iter()
        .filter_map(|path| fs::metadata(path).ok())
        .any(|entry| (entry.dev(), entry.ino()) == (stat.dev(), stat.ino()))
}

#[cfg(not(unix))]
fn credential_alias(_: &fs::Metadata, _: &[PathBuf]) -> bool {
    false
}

/// Check a transfer source's literal path and the identity of its open file.
pub fn share_upload_is_protected(
    home: &Path,
    filename: &Path,
    resolved: &Path,
    stat: &fs::Metadata,
) -> bool {
    let mut paths = credential_paths(home);
    paths.extend(state_credentials(
        &home.join(resources::protected::AWB_STATE),
    ));
    paths.extend(state_credentials(&state_directory(home)));
    if let Ok(cwd) = env::current_dir() {
        paths.extend(
            resources::protected::WORKSPACE_CREDENTIALS
                .iter()
                .map(|name| cwd.join(name)),
        );
    }
    credential_alias(stat, &paths) || listed_path(filename, &paths) || listed_path(resolved, &paths)
}

/// Check the requested destination and the destination under the validated parent.
pub fn share_download_is_protected(
    home: &Path,
    cwd: &Path,
    filename: &Path,
    target: &Path,
) -> bool {
    let policy = Policy::new(Some(state_directory(home).join(WORKERS_FILE)), cwd);
    let mut files = ProtectedFiles::new(
        Some(home),
        None,
        None,
        policy.file.as_deref(),
        policy.load(),
    );
    files.add_workspace(cwd);
    files.add(PathClass::Trusted, download_roots(home));
    WRITE_PROTECTIONS.into_iter().any(|(kind, _, _)| {
        let entries = files.get(kind);
        listed_path(filename, entries) || listed_path(target, entries)
    })
}

struct ProtectedPaths {
    home: PathBuf,
    paths: ProtectedFiles,
    secrets: Vec<PathBuf>,
}

impl ProtectedPaths {
    fn new(context: &Context<'_>, cwd: &Path) -> Self {
        let mut files = context.protected_files();
        files.add_workspace(cwd);
        if cwd != context.cwd {
            files.add_workspace(context.cwd);
        }
        Self {
            home: context.home.to_owned(),
            secrets: files.get(PathClass::Credentials).to_vec(),
            paths: ProtectedFiles(files.0.map(|entries| {
                let mut all: Vec<_> = entries
                    .into_iter()
                    .flat_map(|path| path_variants(&path))
                    .collect();
                all.sort_unstable();
                all.dedup();
                all
            })),
        }
    }

    fn matches(&self, kind: PathClass, raw: &str, cwd: &Path, ancestor: bool) -> bool {
        if raw.is_empty() || raw.contains('\0') {
            return false;
        }
        let path = self.path(raw, cwd);
        path_variants(&path).any(|target| {
            self.paths.get(kind).iter().any(|entry| {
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

// Resolve the longest existing prefix without requiring the write target
// or its immediate parent to exist.
fn canonical_prefix(path: &Path) -> PathBuf {
    for ancestor in path.ancestors() {
        if let Ok(canonical) = fs::canonicalize(ancestor) {
            if let Ok(rest) = path.strip_prefix(ancestor) {
                return canonical.join(rest);
            }
        }
    }
    path.to_owned()
}

fn path_variants(path: &Path) -> impl Iterator<Item = PathBuf> {
    let initial = lexical(path);
    let resolution = resolve_links(path);
    // On Windows a tool such as Git may report the long spelling of a
    // checkout under an 8.3 path. Include that spelling for every adapter.
    #[cfg(windows)]
    let canonical = canonical_prefix(&initial);
    #[cfg(windows)]
    let canonical_resolution = resolution
        .as_deref()
        .filter(|resolved| *resolved != initial.as_path())
        .map(canonical_prefix);
    [
        Some(initial),
        resolution,
        #[cfg(windows)]
        Some(canonical),
        #[cfg(windows)]
        canonical_resolution,
    ]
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

fn prepare_input(context: &Context<'_>, request: &Request) -> Option<Value> {
    let harness = context.harness;
    let route = t3_route(&request.tool);
    if harness == Harness::Copilot
        || (route != "delegate_task" && !(harness == Harness::Codex && route == "spawn_agent"))
    {
        return None;
    }
    builtins::prepare_dispatch(
        harness.name(),
        route,
        &request.input,
        context.policy.profile(context.cwd).unwrap_or(&Value::Null),
    )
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
    let mut result = HookEffects::default();
    result.record(&findings, audit);
    if kind == "Stop" {
        return findings
            .iter()
            .any(|(check, _)| *check == Check::WbMsgFooter)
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
