//! Native identity-sensitive AWB policy. Identity comes from harness-owned
//! fields, local enrollment, and the T3 projection, never from dispatch text.

use crate::protocol::route;
use policy::builtins::{self, Check, LiveRules};
use policy::compat::{valid_fact_identifier, Fact, Facts};

pub(crate) mod codex;
mod dispatch;
mod invocation;
mod message;
mod roster;
mod schedule;
mod signing;
mod sqlite;
mod state;
mod turn;

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use state::{Paths, Profiles, Slot, Thread};
use std::borrow::Cow;

/// The local thread fields consumed by one-shot job admission.
pub struct LocalOneShotWorker {
    pub relationship: String,
    pub parent: String,
    pub provider: Option<String>,
    pub model: String,
}

/// Check an ambient thread ID against the local T3 projection. This lookup
/// supplies local evidence only. Caller authentication requires separate proof.
pub fn local_one_shot_worker(t3_home: &std::path::Path, id: &str) -> Option<LocalOneShotWorker> {
    // Project only admission fields. Keep deleted rows in the uniqueness
    // check so a live and a deleted row cannot resolve to one identity.
    const SQL: &str = "SELECT json_object(
            'relationship', json_extract(payload_json, '$.lineage.relationshipToParent'),
            'parent', json_extract(payload_json, '$.lineage.parentThreadId'),
            'provider', json_extract(payload_json, '$.providerInstanceId'),
            'model', json_extract(payload_json, '$.modelSelection.model'),
            'deleted', json_extract(payload_json, '$.deletedAt') IS NOT NULL)
        FROM orchestration_v2_projection_threads WHERE thread_id = ?1 LIMIT 2";
    let id = nonblank(id)?;
    let database = state::database(&t3_home.join("userdata"));
    let rows = database.get()?.json(SQL, &[Some(id)], 2).ok()?;
    let [row] = rows.as_slice() else {
        return None;
    };
    if row["deleted"] != 0 {
        return None;
    }
    let provider = match &row["provider"] {
        Value::Null => None,
        Value::String(provider) => Some(provider.clone()),
        _ => return None,
    };
    Some(LocalOneShotWorker {
        relationship: exact_field(row, "relationship")?.to_owned(),
        parent: exact_field(row, "parent")
            .filter(|parent| *parent != id)?
            .to_owned(),
        provider,
        model: exact_field(row, "model")?.to_owned(),
    })
}

/// Credential paths for shell, edit and transfer guards. Read only the configured
/// path from trusted settings. The guard never needs the credential itself.
pub fn decision_credentials(home: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut paths = vec![
        home.join(".config/agent-workbench/decide.json"),
        home.join(".local/state/agent-workbench/rust-install.pending.json"),
    ];
    let default = home.join(".awb");
    let alternate = crate::env_path("AWB_HOME").filter(|dir| dir.is_absolute() && dir != &default);
    for dir in std::iter::once(default).chain(alternate) {
        paths.push(dir.join("decide.key"));
        let Ok(bytes) = state::read(&dir.join("config.yml"), 10 * 1024 * 1024) else {
            continue;
        };
        if let Ok(config) = serde_yaml::from_slice::<serde_yaml::Value>(&bytes) {
            if let Some(key) = config
                .get("decide")
                .and_then(|value| value.get("api_key_file"))
                .and_then(serde_yaml::Value::as_str)
                .filter(|path| !path.trim().is_empty())
            {
                paths.push(dir.join(key));
            }
        }
    }
    paths
}

pub(crate) type Observation = (Check, Cow<'static, str>);
type Observations = Vec<Observation>;
const READ_ONLY: Observation = (
    Check::ReadOnlyWorker,
    Cow::Borrowed("Read-only Workers cannot change files or state."),
);

pub(crate) fn inspect(
    harness: &str,
    event: &Map<String, Value>,
    tool: &str,
    input: &Value,
    home: &std::path::Path,
    state: &std::path::Path,
) -> Observations {
    if harness == "copilot" {
        return Vec::new();
    }
    let paths = Paths::local(home, state);
    inspect_at(harness, event, tool, input, &paths)
}

pub(crate) struct Location<'a> {
    pub home: &'a std::path::Path,
    pub state: &'a std::path::Path,
    pub cwd: &'a std::path::Path,
    pub workers: Option<&'a std::path::Path>,
}

pub(crate) struct Inspection {
    pub findings: Observations,
    pub updated_input: Option<Value>,
    pub read_only: bool,
    pub manager: bool,
    pub work_approved: bool,
    pub role: &'static str,
    pub enrolment_hint: Option<String>,
    pub projection: Option<Value>,
    pub approval_ref: Option<Value>,
    pub approvals_used: Vec<Value>,
    pub required_failover: Option<Value>,
    pub codex_shell_read: bool,
}

#[derive(Default)]
struct Effects {
    input: Option<Value>,
    approvals_used: Vec<Value>,
    required_failover: Option<Value>,
    codex_shell_read: bool,
}

pub(crate) fn inspect_pretool(
    harness: &str,
    event: &Map<String, Value>,
    tool: &str,
    input: &Value,
    location: Location<'_>,
) -> Inspection {
    inspect_pretool_shell(harness, event, tool, input, location, &[], false)
}

pub(crate) fn inspect_pretool_shell(
    harness: &str,
    event: &Map<String, Value>,
    tool: &str,
    input: &Value,
    location: Location<'_>,
    commands: &[&codex::Command],
    default_shell: bool,
) -> Inspection {
    inspect_pretool_as(
        harness,
        event,
        (tool, tool),
        input,
        location,
        commands,
        default_shell,
    )
}

/// Apply schedule checks to shell automation, retaining the observed shell route.
pub(crate) fn inspect_shell_schedule(
    harness: &str,
    event: &Map<String, Value>,
    tool: &str,
    input: &Value,
    location: Location<'_>,
) -> Inspection {
    inspect_pretool_as(
        harness,
        event,
        ("CronCreate", tool),
        input,
        location,
        &[],
        false,
    )
}

fn inspect_pretool_as(
    harness: &str,
    event: &Map<String, Value>,
    (tool, observed_tool): (&str, &str),
    input: &Value,
    location: Location<'_>,
    commands: &[&codex::Command],
    default_shell: bool,
) -> Inspection {
    if harness == "copilot" {
        return Inspection {
            findings: Vec::new(),
            updated_input: None,
            read_only: false,
            manager: false,
            work_approved: false,
            role: "unknown",
            enrolment_hint: None,
            projection: None,
            approval_ref: None,
            approvals_used: Vec::new(),
            required_failover: None,
            codex_shell_read: false,
        };
    }
    let paths = Paths::local(location.home, location.state);
    let mut ctx = Context::load(
        harness,
        event,
        &paths,
        location.workers,
        Some(location.cwd),
        pretool_event(event),
    );
    ctx.observed_tool = Some(observed_tool);
    inspect_with_context(&ctx, tool, input, (commands, default_shell, location.cwd))
}

/// Admission already verified the registered Worker. Check the same policy
/// snapshot without resolving the caller again or consuming a job claim.
pub(crate) fn inspect_admitted_job(
    harness: &str,
    event: &Map<String, Value>,
    tool: &str,
    input: &Value,
    location: Location<'_>,
    bundle: &Value,
) -> Observations {
    let mut findings = Vec::new();
    let policy = &bundle["base"]["policy"];
    if policy.is_object() && policy.get("rule_mode").is_none_or(|mode| mode == "preview") {
        return findings;
    }
    let profiles = Profiles::from_document(
        bundle.clone(),
        location.home,
        location.workers.and_then(crate::workers_home),
        event,
        Some(location.cwd),
        true,
    );
    match profiles {
        Ok(profiles) => {
            if let Some(rules) = profile_rules(&profiles, &mut findings) {
                invocation::check_observed(harness, "worker", tool, input, rules, &mut findings);
            }
        }
        Err(_) => signal(
            &mut findings,
            Check::ConfiguredRule,
            builtins::LIVE_POLICY_UNAVAILABLE,
        ),
    }
    findings
}

fn inspect_with_context(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    shell: (&[&codex::Command], bool, &std::path::Path),
) -> Inspection {
    let mut effects = Effects::default();
    let findings = evaluate(ctx, tool, input, Some(&mut effects), shell);
    let (work_approved, approval_ref) = turn::current_approval(ctx);
    Inspection {
        findings,
        updated_input: effects.input,
        read_only: ctx.read_only(),
        manager: ctx.manager,
        work_approved,
        role: ctx.role(),
        enrolment_hint: ctx.enrolment_hint(),
        projection: ctx.audit_projection(),
        approval_ref,
        approvals_used: effects.approvals_used,
        required_failover: effects.required_failover,
        codex_shell_read: effects.codex_shell_read,
    }
}

fn inspect_at(
    harness: &str,
    event: &Map<String, Value>,
    tool: &str,
    input: &Value,
    paths: &Paths,
) -> Observations {
    evaluate(
        &Context::load(harness, event, paths, None, None, pretool_event(event)),
        tool,
        input,
        None,
        (&[], false, &paths.home),
    )
}

fn pretool_event(event: &Map<String, Value>) -> bool {
    matches!(event.get("hook_event_name"), None | Some(Value::Null))
        || event.get("hook_event_name").and_then(Value::as_str) == Some("PreToolUse")
}

fn evaluate(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    output: Option<&mut Effects>,
    (commands, default_shell, cwd): (&[&codex::Command], bool, &std::path::Path),
) -> Observations {
    let (harness, event) = (ctx.harness, ctx.event);
    let mut effects = Effects::default();
    let mut findings = Vec::new();
    match event.get("hook_event_name").and_then(Value::as_str) {
        Some("UserPromptSubmit") => {
            turn::prompt_submit(ctx, &mut findings);
            return findings;
        }
        Some("Stop") => {
            message::stop(ctx, &mut findings);
            return findings;
        }
        Some("PostToolUse") => {
            dispatch_post(ctx, tool, &mut findings);
            return findings;
        }
        Some("PreToolUse") | None => {}
        Some(_) => return findings,
    }

    let normalized = tool.replace('-', "_");
    let route = route(&normalized);
    let observed_tool = ctx.observed_tool.unwrap_or(tool);
    // The outer wrapper has no identity-sensitive action. Its resolved
    // members go through the same admission rules at the adapter boundary.
    if matches!(
        route,
        "tool_call" | "call_mcp_tool" | "batch" | "batch_tools" | "parallel_tool_calls"
    ) {
        invocation::check(ctx, observed_tool, input, &mut findings);
        return findings;
    }
    roster::observe(ctx, &mut findings);
    codex::check(
        ctx,
        commands,
        default_shell,
        cwd,
        &mut findings,
        &mut effects,
    );
    if let Some((check, reason)) = builtins::native_authority_rule(route, || ctx.native_authority())
    {
        signal(&mut findings, check, reason);
    }
    match route {
        "t3_thread_list" | "t3_thread_read" => observe_thread(ctx, route, input, &mut findings),
        "delegate_task" => {
            dispatch::t3_delegate(ctx, input, &mut findings, &mut effects.approvals_used)
        }
        "t3_thread_launch" | "create_threads" | "t3_thread_configure" => dispatch::thread_model(
            ctx,
            route,
            input,
            &mut findings,
            &mut effects.approvals_used,
        ),
        "spawn_agent" | "Agent" | "Task" => dispatch::native_dispatch(
            ctx,
            route,
            input,
            &mut findings,
            &mut effects.approvals_used,
        ),
        "invoke_subagent" | "define_subagent" | "swarm" | "run_workflow"
            if harness == "antigravity" =>
        {
            signal(
                &mut findings,
                Check::NativeSubagent,
                "Dispatch Antigravity Workers with T3 delegate_task.",
            );
            if ctx.read_only() {
                findings.push(READ_ONLY);
            } else {
                signal(
                    &mut findings,
                    Check::WorkerConfig,
                    "Could not verify the model or permissions of a native Antigravity child.",
                );
            }
        }
        "ask_question" if harness == "antigravity" => {
            let active = schedule::active_background(ctx);
            for &(check, reason) in builtins::background_question_rules(active) {
                signal(&mut findings, check, reason);
            }
        }
        "schedule_task" | "run_scheduled_task_now" | "delete_scheduled_task" => {
            if let Some(key) = schedule::schedule(ctx, route, input, &mut findings) {
                if output.is_some() && input.is_object() {
                    let mut replacement = input.clone();
                    replacement["clientRequestId"] = Value::String(key);
                    effects.input = Some(replacement);
                }
            }
        }
        "CronCreate" | "ScheduleWakeup" => {
            schedule::schedule(ctx, route, input, &mut findings);
        }
        "schedule" if harness == "antigravity" => {
            schedule::schedule(ctx, route, input, &mut findings);
        }
        "Skill" if input["skill"] == "loop" => {
            schedule::schedule(ctx, route, input, &mut findings);
        }
        "watch_pull_request" => watch(ctx, input, &mut findings),
        _ => {}
    }
    if let Some(delivery) = message::Delivery::for_tool(route, input) {
        message::check(
            ctx,
            input,
            delivery,
            output.is_some(),
            &mut findings,
            &mut effects,
        );
    }
    if schedule::is_write(harness, route, input) {
        schedule::check_live(ctx, route, input, &mut findings);
    }

    let edit = is_edit(harness, route, input);
    if edit && ctx.read_only() {
        findings.push(READ_ONLY);
    }
    if !findings.iter().any(|(check, _)| check.denies()) {
        let preview = route
            .strip_prefix("t3_preview_")
            .or_else(|| route.strip_prefix("preview_"));
        turn::check(
            ctx,
            route,
            input,
            edit,
            preview,
            &mut findings,
            &mut effects.approvals_used,
        );
    }
    invocation::check(ctx, observed_tool, input, &mut findings);
    if let Some(output) = output {
        output.codex_shell_read = effects.codex_shell_read;
        if !findings.iter().any(|(check, _)| check.denies()) {
            *output = effects;
        }
    }
    findings.dedup();
    findings
}

fn live_rules<'a>(ctx: &'a Context<'_>, findings: &mut Observations) -> Option<&'a LiveRules> {
    if ctx.profiles_error {
        signal(
            findings,
            Check::ConfiguredRule,
            builtins::LIVE_POLICY_UNAVAILABLE,
        );
        return None;
    }
    profile_rules(ctx.profiles.as_ref()?, findings)
}

fn profile_rules<'a>(profiles: &'a Profiles, findings: &mut Observations) -> Option<&'a LiveRules> {
    match &profiles.live_rules {
        Ok(rules) => rules.as_ref(),
        Err(reason) => {
            signal(findings, Check::ConfiguredRule, *reason);
            None
        }
    }
}

fn sender_facts(ctx: &Context<'_>) -> Facts {
    let mut facts = Facts::new();
    if let role @ ("manager" | "worker") = ctx.role() {
        facts.insert("senderRole".into(), Fact::Label(role.into()));
    }
    identifier_fact(
        &mut facts,
        "senderThread",
        ctx.caller
            .get()
            .filter(|thread| !ctx.native_worker || thread.child())
            .map(|thread| thread.id.as_str()),
    );
    identifier_fact(&mut facts, "senderEnvironment", ctx.environment.as_deref());
    facts
}

fn identifier_fact(facts: &mut Facts, name: &str, value: Option<&str>) {
    if let Some(value) = value.filter(|value| valid_fact_identifier(value)) {
        facts.insert(name.into(), Fact::Label(value.into()));
    }
}

fn is_edit(harness: &str, tool: &str, input: &Value) -> bool {
    if matches!(
        tool,
        "Edit" | "Write" | "NotebookEdit" | "MultiEdit" | "apply_patch"
    ) {
        return true;
    }
    if harness != "antigravity" {
        return false;
    }
    if matches!(tool, "manage_task" | "manage_subagents") {
        let mut action = ["Action", "action"]
            .into_iter()
            .filter_map(|key| input.get(key));
        let first = action.next().and_then(Value::as_str);
        return action.next().is_some()
            || !(first == Some("list") || (tool == "manage_task" && first == Some("status")));
    }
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
}

fn observe_thread(ctx: &Context<'_>, tool: &str, input: &Value, findings: &mut Observations) {
    if let Some(reason) = builtins::thread_observation(&ctx.policy()["thread_limits"], tool, input)
    {
        signal(findings, Check::ThreadObservation, reason);
    }
}

fn watch(ctx: &Context<'_>, input: &Value, findings: &mut Observations) {
    let target = field(input, "threadId").is_some()
        || (field(input, "repository").is_some()
            && input["number"].as_u64().is_some_and(|number| number > 0))
        || field(input, "url").is_some_and(|url| {
            let Some((_, rest)) = url.split_once("://") else {
                return false;
            };
            let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
            !host.is_empty()
                && path.split('/').filter(|part| !part.is_empty()).count() >= 4
                && field(input, "host").is_none_or(|input_host| input_host == host)
        });
    if !target {
        signal(findings, Check::PrWatchTarget, "");
    }
    if !ctx.manager {
        signal(findings, Check::WorkerAutomationAdvisory, "");
    }
}

fn dispatch_post(ctx: &Context<'_>, tool: &str, findings: &mut Observations) {
    if ctx.harness != "claude" || !matches!(tool, "Agent" | "Task") {
        return;
    }
    let response = ctx.event.get("tool_response").unwrap_or(&Value::Null);
    if !matches!(
        response["status"].as_str(),
        Some("async_launched" | "completed")
    ) {
        return;
    }
    let agent = field(response, "agentType").or_else(|| {
        ctx.event
            .get("tool_input")
            .and_then(|input| field(input, "subagent_type"))
    });
    let tier = agent
        .and_then(|name| ctx.config()["tiers"].get(name))
        .unwrap_or(&Value::Null);
    let expected = if tier["harness"] == "codex" {
        field(tier, "claude_route")
    } else {
        field(tier, "model")
    };
    if expected
        .zip(field(response, "resolvedModel"))
        .is_some_and(|(expected, actual)| expected != actual)
    {
        signal(findings, Check::InheritedModel, "");
    }
}

struct Context<'a> {
    harness: &'a str,
    event: &'a Map<String, Value>,
    observed_tool: Option<&'a str>,
    paths: &'a Paths,
    db: Slot<sqlite::Database>,
    caller: Slot<Thread>,
    profiles: Option<Profiles>,
    profiles_error: bool,
    live_policy_error: bool,
    environment: Option<String>,
    roster: roster::Shadow,
    session: Option<&'a str>,
    native_worker: bool,
    manager: bool,
}

impl<'a> Context<'a> {
    #[cfg(test)]
    fn new(
        harness: &'a str,
        event: &'a Map<String, Value>,
        paths: &'a Paths,
        workers: Option<&'a std::path::Path>,
        cwd: Option<&std::path::Path>,
    ) -> Self {
        Self::load(harness, event, paths, workers, cwd, false)
    }

    fn load(
        harness: &'a str,
        event: &'a Map<String, Value>,
        paths: &'a Paths,
        workers: Option<&'a std::path::Path>,
        cwd: Option<&std::path::Path>,
        live_scope: bool,
    ) -> Self {
        let session = native_session(event);
        let native_worker = native_subagent(event);
        let db = paths.database();
        let caller = match (&db, harness) {
            (Slot::Resolved(db), "antigravity") => {
                paths.ambient.as_deref().map_or(Slot::Absent, |id| {
                    let row = state::thread(db, id);
                    // Custom provider instance IDs are valid. An explicit built-in
                    // provider for another harness cannot enroll here.
                    if row
                        .get()
                        .and_then(Thread::provider)
                        .is_some_and(|provider| {
                            matches!(provider, "codex" | "claude" | "claudeAgent" | "copilot")
                        })
                    {
                        Slot::Invalid
                    } else {
                        row
                    }
                })
            }
            // Claude's native subagents can share the Manager's session ID.
            (Slot::Resolved(_), "claude") if native_worker => Slot::Absent,
            (Slot::Resolved(db), "claude" | "codex") => session.map_or(Slot::Absent, |id| {
                state::native_thread(
                    db,
                    id,
                    if harness == "codex" {
                        "codex"
                    } else {
                        "claudeAgent"
                    },
                )
            }),
            (Slot::Invalid, _) => Slot::Invalid,
            (Slot::Absent, "codex") if paths.ambient.is_some() => Slot::Invalid,
            _ => Slot::Absent,
        };
        let manager = !native_worker
            && match harness {
                "antigravity" | "codex" => state::enrolled(paths, harness, session, &caller),
                "claude" => match &caller {
                    Slot::Resolved(row) => row.top(),
                    Slot::Absent => true,
                    Slot::Invalid | Slot::Ambiguous => false,
                },
                _ => false,
            };
        let profiles = Profiles::load(paths, event, workers, cwd, live_scope);
        let profiles_error = profiles.is_err();
        let profiles = profiles.ok().flatten();
        let live_policy_error = profiles_error
            || profiles
                .as_ref()
                .is_some_and(|profiles| profiles.live_rules.is_err());
        Self {
            harness,
            event,
            observed_tool: None,
            paths,
            db,
            caller,
            profiles,
            profiles_error,
            live_policy_error,
            environment: paths.environment(),
            roster: roster::Shadow::load(paths),
            session,
            native_worker,
            manager,
        }
    }

    fn audit_projection(&self) -> Option<Value> {
        if matches!(self.caller, Slot::Ambiguous) {
            return Some(json!({
                "t3_thread_id": null, "t3_environment_id": null, "lane_id": null,
                "roster_generation": null, "ambiguous": true,
            }));
        }
        let caller = self
            .caller
            .get()
            .filter(|row| !self.native_worker || row.child())?;
        let thread = safe_identifier(&caller.id)?;
        let environment = self.environment.as_deref().and_then(safe_identifier);
        let roster = self.roster.snapshot();
        let lane = roster.and_then(|snapshot| roster::owner(self, snapshot));
        Some(json!({
            "t3_thread_id": thread,
            "t3_environment_id": environment,
            "lane_id": lane.and_then(|lane| field(lane, "id")),
            "roster_generation": lane.and(roster).and_then(|snapshot| snapshot["generation"].as_u64()),
            "ambiguous": false,
        }))
    }

    fn enrolment_hint(&self) -> Option<String> {
        if self.manager || self.native_worker {
            return None;
        }
        match (self.harness, &self.caller) {
            ("codex", caller) => {
                let session = safe_identifier(self.session?)?;
                let target = match caller {
                    Slot::Absent => format!("session {session}"),
                    Slot::Resolved(thread) if thread.top() => format!(
                        "T3 thread {} under threads in codex-managers.json",
                        safe_identifier(&thread.id)?
                    ),
                    _ => return None,
                };
                Some(format!("This top-level Codex session is not enrolled as a Manager. To use Manager rules, ask the harness owner to enrol {target}."))
            }
            ("antigravity", Slot::Resolved(thread)) if thread.top() => Some(format!(
                "This top-level Antigravity thread is not enrolled as a Manager, so Worker rules apply. To use Manager rules, ask the harness owner to enrol thread {}.",
                safe_identifier(&thread.id)?
            )),
            _ => None,
        }
    }

    fn role(&self) -> &'static str {
        if self.manager {
            "manager"
        } else if self.native_worker
            || self.harness == "codex"
            || self.caller.get().is_some_and(Thread::child)
        {
            "worker"
        } else {
            "unknown"
        }
    }

    fn config(&self) -> &Value {
        self.profiles
            .as_ref()
            .map_or(&Value::Null, Profiles::selected)
    }

    fn policy(&self) -> &Value {
        self.profiles
            .as_ref()
            .map_or(&Value::Null, Profiles::policy)
    }

    fn base(&self) -> &Value {
        self.profiles.as_ref().map_or(&Value::Null, Profiles::base)
    }

    fn native_authority(&self) -> bool {
        self.manager
            && (self.harness != "claude"
                || (self.session.is_some()
                    && (self.paths.ambient.is_none()
                        || self.caller.get().is_some_and(Thread::top))))
    }

    fn registered_claude_manager(&self, caller: &Thread) -> bool {
        caller.top()
            && (contains(&self.policy()["manager_threads"], &caller.id)
                || caller.model().is_some_and(|model| {
                    rows(&self.policy()["manager_model_pairs"])
                        .any(|pair| pair["thread"] == caller.id && pair["model"] == model)
                }))
    }

    fn ambient_thread(&self) -> Slot<Thread> {
        self.db
            .get()
            .zip(self.paths.ambient.as_deref())
            .map_or(Slot::Absent, |(db, id)| state::thread(db, id))
    }

    fn read_only(&self) -> bool {
        if self.harness == "antigravity" && self.manager {
            return false;
        }
        self.read_only_in(self.config())
            || self.profiles.as_ref().is_some_and(|profiles| {
                !std::ptr::eq(profiles.selected(), profiles.caller())
                    && self.read_only_in(profiles.caller())
            })
    }

    fn read_only_in(&self, config: &Value) -> bool {
        let mapped_tier =
            self.caller.get().filter(|row| row.child()).and_then(|row| {
                dispatch::match_tier(config, row.model(), row.provider(), None).tier
            });
        if let Some((_, tier)) = mapped_tier {
            return tier["access"] == "read-only";
        }
        if self.harness == "antigravity" {
            return true;
        }
        if let Some(name) = self.event.get("agent_type").and_then(Value::as_str) {
            let tier = &config["tiers"][name];
            return tier["provider"].is_null() && tier["access"] == "read-only";
        }
        false
    }
}

fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn contains(value: &Value, needle: &str) -> bool {
    rows(value).any(|item| item == needle)
}

fn has(value: &Value, key: &str) -> bool {
    value.get(key).is_some()
}

fn flag(value: &Value, key: &str) -> bool {
    value[key] == true
}

fn nonblank(text: &str) -> Option<&str> {
    let text = text.trim();
    (!text.is_empty()).then_some(text)
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).and_then(nonblank)
}

// Native routing and model IDs are compared as exact tokens.
fn exact_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| nonblank(value).is_some())
}

fn session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 255
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn native_session(event: &Map<String, Value>) -> Option<&str> {
    event
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|id| session_id(id))
}

fn native_subagent(event: &Map<String, Value>) -> bool {
    ["agent_id", "agent_type"]
        .iter()
        .any(|key| event.get(*key).is_some_and(|value| !value.is_null()))
}

pub(crate) fn verify_t3_run(
    event: &Map<String, Value>,
    home: &std::path::Path,
    state: &std::path::Path,
    run: &str,
    choice: &policy::RunChoice,
) -> bool {
    let paths = Paths::local(home, state);
    verify_t3_run_at(event, &paths, run, choice).is_some()
}

fn verify_t3_run_at(
    event: &Map<String, Value>,
    paths: &Paths,
    run: &str,
    choice: &policy::RunChoice,
) -> Option<()> {
    let driver = match choice.harness.as_str() {
        "codex" => "codex",
        "claude" => "claudeAgent",
        _ => return None,
    };
    // Harness-native nested agents may borrow the outer session ID.
    if native_subagent(event) {
        return None;
    }
    let session = native_session(event)?;
    state::bound_worker_run(
        paths.database().get()?,
        driver,
        session,
        run,
        choice.instance.as_deref()?,
        &choice.model,
        paths.ambient.as_deref(),
    )
}

fn sha256(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn signal(findings: &mut Observations, check: Check, reason: impl Into<Cow<'static, str>>) {
    findings.push((check, reason.into()));
}

fn safe_identifier(value: &str) -> Option<&str> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte))
    {
        return None;
    }
    let lowered = value.to_ascii_lowercase();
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
    .any(|prefix| lowered.starts_with(prefix))
        || (lowered.starts_with("akia") && value.len() == 20)
        || (lowered.starts_with("eyj") && lowered.contains(".eyj"));
    (!credential).then_some(value)
}

fn approval_reference(prompt: Option<&str>, prefix: &str) -> Option<String> {
    let mut refs = prompt?
        .lines()
        .filter_map(|line| line.strip_prefix(prefix))
        .filter(|reference| {
            reference
                .chars()
                .next()
                .is_some_and(|ch| !ch.is_whitespace())
        });
    let reference = refs.next()?.trim_end();
    if refs.next().is_some() {
        return None;
    }
    let reference = reference
        .strip_prefix('<')
        .and_then(|text| text.strip_suffix('>'))
        .or_else(|| {
            let (label, link) = reference.strip_prefix('[')?.split_once("](")?;
            (!label.contains(['[', ']']) && !link.contains('('))
                .then(|| link.strip_suffix(')'))
                .flatten()
        })
        .unwrap_or(reference);
    decision_reference(reference)
}

fn decision_reference(reference: &str) -> Option<String> {
    if reference.len() > 128 || reference.contains(['\r', '\n', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let reference = reference.to_ascii_lowercase();
    let uuid = |value: &str| {
        value.len() == 36
            && value.bytes().enumerate().all(|(index, byte)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
    };
    if let Some((environment, thread)) = reference
        .strip_prefix("t3-thread://v2/")
        .and_then(|refstr| refstr.split_once('/'))
        .or_else(|| {
            reference
                .strip_prefix("t3-thread:")
                .and_then(|refstr| refstr.split_once(':'))
        })
    {
        return (uuid(environment) && uuid(thread))
            .then(|| format!("t3-thread:{environment}:{thread}"));
    }
    if let Some(id) = reference
        .strip_prefix("decision:")
        .or_else(|| reference.strip_prefix("decision #"))
        .or_else(|| reference.strip_prefix("decision "))
    {
        return receipt_number(id).then(|| format!("decision:{id}"));
    }
    reference
        .split_once(':')
        .is_some_and(|(thread, id)| {
            thread.len() == 8
                && thread.bytes().all(|byte| byte.is_ascii_hexdigit())
                && receipt_number(id)
        })
        .then_some(reference)
}

fn record_approval(approvals: &mut Vec<Value>, rule: &'static str, reference: Option<String>) {
    let row = json!({"rule": rule, "group": "hard", "decision_ref": reference});
    if !approvals.contains(&row) {
        approvals.push(row);
    }
}

fn receipt_number(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 16
        && !id.starts_with('0')
        && id.bytes().all(|byte| byte.is_ascii_digit())
}

fn parse_timestamp(text: &str) -> Option<time::OffsetDateTime> {
    let bytes = text.as_bytes();
    let decimal = |start, end| {
        let string = text.get(start..end)?;
        string
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| string.parse::<u32>().ok())
            .flatten()
    };
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || bytes.get(10) != Some(&b'T')
        || bytes.get(13) != Some(&b':')
    {
        return None;
    }
    let mut offset_start = 16;
    let mut second = 0;
    let mut nanos = 0;
    if bytes.get(16) == Some(&b':') {
        second = decimal(17, 19)?;
        offset_start = 19;
        if bytes.get(19) == Some(&b'.') {
            offset_start = 20
                + bytes
                    .get(20..)?
                    .iter()
                    .take_while(|byte| byte.is_ascii_digit())
                    .count();
            let length = (offset_start - 20).min(9);
            if length == 0 {
                return None;
            }
            nanos = decimal(20, 20 + length)? * 10_u32.pow((9 - length) as u32);
        }
    }
    let offset = match text.get(offset_start..)? {
        "Z" => time::UtcOffset::UTC,
        part if part.len() == 6 && part.as_bytes()[3] == b':' => {
            let sign = match part.as_bytes()[0] {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            time::UtcOffset::from_hms(
                sign * decimal(offset_start + 1, offset_start + 3)? as i8,
                sign * decimal(offset_start + 4, offset_start + 6)? as i8,
                0,
            )
            .ok()?
        }
        _ => return None,
    };
    let date = time::Date::from_calendar_date(
        decimal(0, 4)? as i32,
        time::Month::try_from(decimal(5, 7)? as u8).ok()?,
        decimal(8, 10)? as u8,
    )
    .ok()?;
    let clock = time::Time::from_hms_nano(
        decimal(11, 13)? as u8,
        decimal(14, 16)? as u8,
        second as u8,
        nanos,
    )
    .ok()?;
    Some(date.with_time(clock).assume_offset(offset))
}

#[cfg(test)]
mod tests;
