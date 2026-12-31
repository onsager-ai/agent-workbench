//! Built-in hook rules. Adapters report observations and attach contextual evidence.

use crate::compat::{compiled_rule, evaluate_configured, ConfiguredEffect, ConfiguredRule, Facts};
use crate::engine::{Effect, Finding};
use serde_json::Value;
use std::collections::BTreeSet;

mod browser;
mod dispatch;
pub mod messaging;
pub mod scheduling;
pub use browser::{bot_browser_rule, valid_browser_url, BrowserRequest};
pub use dispatch::{
    exact_manager_model, expanded_runtime, inherits_model, matches_normalized_tier,
    normalized_model, prepare_dispatch, requires_l3_approval, stamp_worker_role,
};

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum AuditKind {
    Block,
    AdvisoryDefault,
    AdvisoryMonitored,
    Error,
    Rewrite,
}

#[derive(Debug)]
pub struct Rule {
    pub id: &'static str,
    pub scope: &'static str,
    pub effect: Effect,
    pub description: &'static str,
    pub audit: AuditKind,
    public: bool,
}

macro_rules! builtin_rules {
    ($($check:ident: ($id:literal, $scope:literal, $effect:ident, $audit:ident, $description:literal, $public:literal)),+ $(,)?) => {
        /// The observation that makes a built-in rule applicable.
        #[derive(Debug, Clone, Copy, Eq, PartialEq)]
        pub enum Check {
            $($check),+
        }

        static RULES: &[Rule] = &[
            $(Rule {
                id: $id,
                scope: $scope,
                effect: Effect::$effect,
                description: $description,
                audit: AuditKind::$audit,
                public: $public,
            }),+
        ];
    };
}

builtin_rules! {
    AntigravityAskQuestion: ("antigravity-ask-question", "Antigravity questions", Deny, Block, "Blocks questions when background work can interrupt them or its status is unavailable.", true),
    BrowserEvaluate: ("browser-evaluate", "Bot browser", Deny, Block, "Blocks script evaluation in a bot browser profile.", true),
    BrowserGrant: ("browser-grant", "Bot browser", Deny, Block, "Requires a current Manager turn with a matching browser grant.", true),
    BrowserManager: ("browser-manager", "Browser", Warn, AdvisoryDefault, "Flags browser use outside an eligible Manager turn.", true),
    BrowserProfile: ("browser-profile", "Bot browser", Deny, Block, "Requires a configured bot browser profile.", true),
    BrowserProfileSwitch: ("browser-profile-switch", "Bot browser", Deny, Block, "Blocks switching bot profiles within a session.", true),
    BrowserState: ("browser-state", "Browser", Deny, Block, "Requires a usable browser session and, for bot profiles, a recorded assignment.", true),
    BrowserTab: ("browser-tab", "Browser", Deny, Block, "Requires a fresh tab with explicit options where the browser check applies.", true),
    BrowserUrl: ("browser-url", "Bot browser", Deny, Block, "Requires a URL within the profile's allowed HTTPS prefixes.", true),
    ChiefInboxAdvisory: ("chief-inbox", "Inbox sends", Warn, AdvisoryDefault, "Records advice on routine messages, footer admission, or result checkpointing for configured inboxes.", true),
    ChiefRouting: ("chief-routing", "Chief inbox sends", Warn, AdvisoryDefault, "Flags senders outside the configured routing policy.", true),
    ChiefRoutingFailover: ("chief-routing-failover", "Chief inbox failover audit", Deny, Block, "Blocks a failover send if its required audit entry cannot be recorded.", true),
    DelegationIsolation: ("delegation-isolation", "Worker dispatch", Warn, AdvisoryDefault, "Flags a dispatch outside the selected tier's preferred isolation.", true),
    DelegationModel: ("delegation-model", "Worker dispatch", Warn, AdvisoryDefault, "Flags missing dispatch model details.", true),
    DelegationTier: ("delegation-tier", "Worker dispatch", Warn, AdvisoryDefault, "Flags a mismatch with the configured Worker tiers.", true),
    ExceptionState: ("exception-state", "Installed exceptions", Deny, Block, "Blocks agent writes to exception configuration or claims.", true),
    ForcePush: ("force-push", "Git pushes", Deny, Block, "Blocks remote history rewrites identified by the protected Git check.", true),
    GithubApiShape: ("github-api-shape", "GitHub shell commands", Warn, AdvisoryDefault, "Flags GitHub API commands outside recognized read-only forms.", true),
    GithubJqSecret: ("github-jq-secret", "GitHub shell commands", Deny, Block, "Blocks GitHub API filters that can read environment or local file inputs.", true),
    GithubPolling: ("github-polling", "GitHub shell commands", Warn, AdvisoryDefault, "Flags GitHub waits and polling.", true),
    HostJobAdmission: ("host-job-admission", "Local host jobs", Deny, Block, "Requires registered one-shot execution for matching host jobs.", true),
    InboxDelivery: ("inbox-delivery", "Inbox sends and queued-message delivery changes", Deny, Block, "Blocks inbox delivery when the destination address or delivery mode cannot be verified.", true),
    InheritedModel: ("inherited-model", "Worker dispatch", Warn, AdvisoryMonitored, "Flags Worker dispatches whose model cannot be confirmed.", true),
    L3Approval: ("l3-approval", "Worker dispatch and thread launch", Deny, Block, "Blocks model or tier selections that require an absent approval reference.", true),
    ManagerEdit: ("manager-edit", "Manager file edits", Warn, AdvisoryDefault, "Flags matching edits without current-turn approval.", true),
    ManagerSharePath: ("manager-share-path", "Manager share transfers", Warn, AdvisoryDefault, "Flags share transfers that differ from staging or path guidance.", true),
    ManagerShellWrite: ("manager-shell-write", "Manager shell commands", Warn, AdvisoryDefault, "Flags matching shell writes without current-turn approval.", true),
    ManagerTurnGrant: ("manager-turn-grant", "Browser", Deny, Block, "Blocks browser calls when the required session assignment cannot be verified.", true),
    ManagerWorkLimit: ("manager-work-limit", "Manager turns", Warn, AdvisoryDefault, "Records when counted calls exceed the per-turn limit.", true),
    ModelOverride: ("model-override", "Worker dispatch", Warn, AdvisoryDefault, "Flags an explicit model that overrides a named Worker's model.", true),
    NativeSubagent: ("native-subagent", "Antigravity native subagents", Warn, AdvisoryDefault, "Flags native Antigravity subagent calls.", true),
    OneShotJob: ("one-shot-job", "Registered one-shot jobs", Deny, Block, "Requires an eligible Worker, a valid assignment, and a standalone foreground call.", true),
    OneShotState: ("one-shot-state", "One-shot job state", Deny, Block, "Blocks protected changes to one-shot policy, the registry, or claims.", true),
    OperatorCommand: ("operator-command", "AWB shell commands", Deny, Block, "Reserves changes to AWB policy, trust, identity mode, and the installed runtime for operators. Blocks protected calls the hook cannot verify.", true),
    OperatorParse: ("operator-command-error", "AWB shell commands", Deny, Error, "Records an evaluation error when a protected command cannot be verified and the hook blocks it.", true),
    OstromConnect: ("ostrom-connect", "Ostrom shell commands", Deny, Block, "Blocks direct Ostrom connection commands identified by the shell check.", true),
    PolicyError: ("policy-error", "Hook evaluation", Warn, AdvisoryMonitored, "Records errors encountered while evaluating hook policy.", true),
    PrWatchTarget: ("pr-watch-target", "PR watches", Warn, AdvisoryDefault, "Flags watches missing an explicit PR or thread target.", true),
    ProtectedBranchAdvisory: ("protected-branch", "Local Git operations", Warn, AdvisoryDefault, "Flags local work on protected branches.", true),
    ProtectedBranchPush: ("protected-branch-push", "Git pushes", Deny, Block, "Blocks pushes to protected branches or when their destination cannot be verified.", true),
    ProtectedBranchReset: ("protected-branch-reset", "Local Git operations", Deny, Block, "Blocks matching resets and forced branch changes that may discard work or rewrite protected history.", true),
    ProtectedConfigWrite: ("protected-config-write", "Installed configuration", Deny, Block, "Blocks agent writes to credentials, grants, or trusted configuration.", true),
    ReadOnlyWorker: ("read-only-worker", "Read-only Worker actions", Deny, Block, "Blocks actions that require write access for an assigned read-only Worker.", true),
    ReviewerIsolation: ("reviewer-isolation", "Worker dispatch", Deny, Block, "Blocks unsupported isolation or sandbox selections for read-only Workers.", true),
    Schedule: ("schedule", "Manager scheduling", Warn, AdvisoryDefault, "Flags scheduling that differs from configured preferences or uses native wakeups.", true),
    ScheduleAuthority: ("schedule-authority", "Manager scheduling", Warn, AdvisoryMonitored, "Records scheduling authority and operation metadata where available.", true),
    ScheduleDuplicate: ("schedule-duplicate", "Manager scheduling", Deny, Block, "Blocks creation or enablement when an equivalent task already exists in the thread.", true),
    ScheduleLoop: ("schedule-loop", "Manager scheduling", Deny, Block, "Blocks creating, changing, enabling, or triggering a schedule from a scheduled turn.", true),
    ScheduleOverlap: ("schedule-overlap", "Manager scheduling", Deny, Block, "Blocks a manual run while the task has an unfinished run.", true),
    ScheduleScope: ("schedule-scope", "Manager scheduling", Deny, Block, "Requires a verified time-based schedule bound to the current environment, project, and thread.", true),
    ShareSafety: ("share-safety", "Share transfers", Deny, Block, "Blocks credential uploads and downloads that would overwrite an existing path.", true),
    ThreadLaunch: ("thread-launch", "T3 thread launches", Warn, AdvisoryDefault, "Flags launches with missing environment, project, or model details.", true),
    ThreadLaunchAuthority: ("thread-launch-authority", "T3 thread changes", Warn, AdvisoryMonitored, "Records the check on thread launch or model changes.", true),
    ThreadObservation: ("thread-observation", "T3 thread reads", Warn, AdvisoryMonitored, "Flags thread reads or lists outside the configured observation limits.", true),
    UnknownAutomation: ("unknown-automation", "Persistent automation", Warn, AdvisoryMonitored, "Records a persistence attempt by a caller whose Worker identity is unconfirmed.", true),
    WbMsgFooter: ("wb-msg-footer", "Inbox sends and Manager replies", Warn, AdvisoryDefault, "Flags missing, invalid, or unstamped message footers where applicable.", true),
    WorkerAutomation: ("worker-automation", "Persistent automation", Deny, Block, "Blocks Workers and unverified callers from creating, changing, enabling, or triggering persistent automation. Pause-only and delete forms are outside this check.", true),
    WorkerAutomationAdvisory: ("worker-automation", "Worker PR watches", Warn, AdvisoryDefault, "Records Worker PR-watch calls.", true),
    WorkerConfig: ("worker-config", "Worker dispatch and thread changes", Deny, Block, "Blocks protected operations when required Worker configuration or model information cannot be verified.", true),
    WorkerConfigUnavailable: ("worker-config-unavailable", "Worker dispatch and thread changes", Warn, AdvisoryMonitored, "Flags missing or unreadable Worker configuration.", true),
    WorkerEffort: ("worker-effort", "Worker dispatch", Warn, AdvisoryDefault, "Flags an effort value that overrides the configured preference.", true),
    WorkerEnvironmentLink: ("worker-environment-link", "Environment links", Deny, Block, "Blocks Worker link and unlink requests.", true),
    WorkerPersistentAutomation: ("worker-persistent-automation", "Persistent automation", Warn, AdvisoryMonitored, "Records a persistence attempt by a known Worker.", true),
    WorkerSandbox: ("worker-sandbox", "Codex Worker dispatch", Deny, Block, "Blocks unsafe sandbox or approval options in supported Codex dispatch forms.", true),
    WorkerSecret: ("worker-secret", "Secret requests", Deny, Block, "Blocks Worker secret requests.", true),
    WorkerSendMode: ("worker-send-mode", "Worker inbox sends", Deny, Block, "Requires queue mode for Worker sends to recognized Managers or configured intake.", true),
    ChiefInbox: ("chief-inbox", "Inbox queue mode", Deny, Block, "Use queue mode for the Chief or Coordinator inbox.", true),
    DeclarativeGuard: ("declarative-guard", "Workspace preflight", Deny, Block, "Blocks operations outside the pinned workspace policy or without required run evidence.", true),
    ConfiguredRule: ("configured-rule", "Observed tool calls, inbox sends and schedule writes", Deny, Block, "Blocks actions restricted by enforced configured policy.", true),
    UnsupportedRewrite: ("hook-input-unsupported", "hook", Deny, Block, "This harness cannot apply the required policy input rewrite.", false),
    HookInput: ("hook-input", "identity", Rewrite, Rewrite, "Apply normalized dispatch, schedule or message input.", false),
}

pub struct LiveRules(Vec<ConfiguredRule<usize>>);

pub const LIVE_POLICY_UNAVAILABLE: &str = "Could not verify enforced configured policy.";

/// Only the compiled preference can suppress this advisory. Unrecognized
/// values retain the default warning.
pub fn github_polling_enabled(policy: &Value) -> bool {
    policy["agent_policy"][Check::GithubPolling.rule().id] != "off"
}

impl LiveRules {
    pub fn load(mode: Option<&Value>, rules: Option<&Value>) -> Result<Option<Self>, &'static str> {
        match mode {
            None => return Ok(None),
            Some(mode) if mode == "preview" => return Ok(None),
            Some(mode) if mode == "enforce" => {}
            Some(_) => return Err(LIVE_POLICY_UNAVAILABLE),
        }

        let mut ids = BTreeSet::new();
        let mut compiled = Vec::new();
        for (index, row) in rules
            .and_then(Value::as_array)
            .ok_or(LIVE_POLICY_UNAVAILABLE)?
            .iter()
            .enumerate()
        {
            let (rule, _) = compiled_rule(row).ok_or(LIVE_POLICY_UNAVAILABLE)?;
            if !ids.insert(row["id"].as_str().ok_or(LIVE_POLICY_UNAVAILABLE)?) {
                return Err(LIVE_POLICY_UNAVAILABLE);
            }
            // The distributed intake rule remains advisory even in enforce mode.
            if rule.action == "inbox.send" && rule.id == "chief-inbox" {
                continue;
            }
            compiled.push(ConfiguredRule {
                id: rule.id,
                action: rule.action,
                conditions: rule.conditions,
                decision: rule.decision,
                reason: rule.reason,
                origin: index + 1,
                shadowed: Vec::new(),
            });
        }
        Ok(Some(Self(compiled)))
    }

    /// Independently compiled scopes can use the same local IDs. Resolve
    /// their findings together so neither scope can grant past the other.
    pub fn restrict_with(&mut self, other: Self) {
        self.0.extend(other.0);
    }

    pub fn denial(&self, action: &str, facts: &Facts) -> Option<String> {
        let result = evaluate_configured(action, facts, &self.0);
        let (rule, detail) = if let Some(rule) = result.missing_rule {
            (rule, "required facts could not be verified")
        } else {
            let detail = match result.decision {
                ConfiguredEffect::Allow => return None,
                ConfiguredEffect::Ask => "approval is required and this hook cannot request it",
                ConfiguredEffect::Deny => "the action is denied",
            };
            (*result.matching.first()?, detail)
        };
        let id = if rule.id.len() <= 128
            && rule
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        {
            rule.id.clone()
        } else {
            format!("at position {}", rule.origin)
        };
        Some(format!(
            "Configured rule {id} blocks {action} because {detail}."
        ))
    }
}

pub fn inventory() -> Vec<&'static Rule> {
    rules().iter().filter(|rule| rule.public).collect()
}

pub fn rules() -> &'static [Rule] {
    RULES
}

impl Check {
    pub fn rule(self) -> &'static Rule {
        &RULES[self as usize]
    }

    pub fn finding(self, reason: impl Into<String>) -> Finding {
        let rule = self.rule();
        Finding {
            source: rule.id.into(),
            effect: rule.effect,
            reason: reason.into(),
        }
    }

    pub fn audit_outcome(self) -> &'static str {
        match self.rule().audit {
            AuditKind::AdvisoryDefault | AuditKind::AdvisoryMonitored => "advisory",
            AuditKind::Block => "block",
            AuditKind::Error => "error",
            AuditKind::Rewrite => "rewrite",
        }
    }

    pub fn enabled_for_shell(self, harness: &str) -> bool {
        harness != "copilot"
            || matches!(
                self,
                Self::OperatorCommand
                    | Self::OperatorParse
                    | Self::ProtectedBranchAdvisory
                    | Self::ProtectedBranchPush
                    | Self::ProtectedBranchReset
                    | Self::ForcePush
                    | Self::PolicyError
            )
    }

    pub fn shell_priority(self) -> u8 {
        match self {
            Self::ExceptionState => 0,
            Self::OneShotState => 1,
            Self::ProtectedConfigWrite => 2,
            Self::OstromConnect => 3,
            Self::ProtectedBranchPush | Self::ProtectedBranchReset | Self::ForcePush => 4,
            Self::GithubJqSecret => 5,
            _ => 6,
        }
    }

    pub fn operator_priority(self) -> Option<u8> {
        match self {
            Self::OperatorParse => Some(0),
            Self::OperatorCommand => Some(1),
            _ => None,
        }
    }

    pub fn denies(self) -> bool {
        self.rule().effect == Effect::Deny
    }
}

/// Ordered outcome for a send before stamp generation.
#[derive(Debug, Eq, PartialEq)]
pub enum MessageMode {
    Keep,
    Queue,
    Reject(Check),
}

pub const WORKER_QUEUE_REASON: &str = r#"Worker sends to a Manager must use mode: "queue" to preserve pending questions. Retry with mode: "queue"."#;

pub const SCHEDULE_ENROLLMENT_REASON: &str = "Persistent automation requires an enrolled Manager.";
pub const WORKER_AUTOMATION_REASON: &str =
    "Only registered Managers can create, change, enable, or trigger persistent automation.";

pub fn message_mode(
    has_target: bool,
    already_queued: bool,
    inbox: bool,
    manager_target: bool,
    worker: bool,
    can_rewrite: bool,
) -> MessageMode {
    if already_queued {
        return MessageMode::Keep;
    }
    if has_target && worker && (inbox || manager_target) {
        return MessageMode::Reject(Check::WorkerSendMode);
    }
    if inbox {
        if has_target && !can_rewrite {
            MessageMode::Reject(Check::ChiefInbox)
        } else {
            MessageMode::Queue
        }
    } else {
        MessageMode::Keep
    }
}

pub fn native_authority_rule(
    route: &str,
    native_authority: impl FnOnce() -> bool,
) -> Option<(Check, &'static str)> {
    let rule = match route {
        "request_secret" => (
            Check::WorkerSecret,
            "Only Managers can request secrets. Report which secret is needed to your Manager.",
        ),
        "t3_environment_link" | "t3_environment_unlink" => (
            Check::WorkerEnvironmentLink,
            "Workers cannot link or unlink environments.",
        ),
        _ => return None,
    };
    (!native_authority()).then_some(rule)
}

/// Schedule authorization uses verified enrollment and caller evidence.
pub struct Scheduler {
    pub read_only: bool,
    pub manager: bool,
    pub claude: bool,
    pub registered_claude: bool,
    pub top: bool,
    pub worker: bool,
}

pub enum ScheduleAuthority {
    Maintenance,
    CheckState,
    ReadOnly,
    Unenrolled(Check),
}

pub fn schedule_authority(
    scheduler: Scheduler,
    route: &str,
    pause_only: bool,
) -> ScheduleAuthority {
    if scheduler.read_only {
        ScheduleAuthority::ReadOnly
    } else if route == "delete_scheduled_task" || (route == "schedule_task" && pause_only) {
        ScheduleAuthority::Maintenance
    } else if !scheduler.manager
        || (scheduler.claude && !scheduler.registered_claude)
        || (remote_schedule(route) && !scheduler.top)
    {
        ScheduleAuthority::Unenrolled(if scheduler.worker {
            Check::WorkerPersistentAutomation
        } else {
            Check::UnknownAutomation
        })
    } else {
        ScheduleAuthority::CheckState
    }
}

pub fn remote_schedule(route: &str) -> bool {
    matches!(route, "schedule_task" | "run_scheduled_task_now")
}

pub fn schedule_state_rule(
    webhook: bool,
    scheduled_run: bool,
    run_now: bool,
    unfinished: bool,
    duplicate: bool,
) -> Option<(Check, &'static str)> {
    [
        (webhook, SCHEDULE_TIME_BASED),
        (scheduled_run, SCHEDULE_LOOP),
        (run_now && unfinished, SCHEDULE_OVERLAP),
        (duplicate, SCHEDULE_DUPLICATE),
    ]
    .into_iter()
    .find_map(|(applies, signal)| applies.then_some(signal))
}

pub const SCHEDULE_SCOPE: (Check, &str) = (
    Check::ScheduleScope,
    "Use a task bound to your current T3 environment, project, and thread.",
);
const SCHEDULE_TIME_BASED: (Check, &str) = (
    Check::ScheduleScope,
    "Manager schedules must be time-based.",
);
pub const SCHEDULE_LOOP: (Check, &str) = (
    Check::ScheduleLoop,
    "Use a separate Manager turn to schedule or run work.",
);
const SCHEDULE_OVERLAP: (Check, &str) = (
    Check::ScheduleOverlap,
    "This task already has an unfinished run.",
);
pub const SCHEDULE_DUPLICATE: (Check, &str) = (
    Check::ScheduleDuplicate,
    "An equivalent schedule already exists. Update the existing task by ID.",
);

/// Operations that publish or prepare a journal revision. Inspection never
/// creates a lock or state directory.
pub fn mutates_policy_journal(operation: &str) -> bool {
    matches!(
        operation,
        "preview" | "approve" | "apply" | "rollback" | "managed"
    )
}

pub fn protected_operation(route: &str, input: &Value) -> bool {
    route.starts_with("preview_")
        || route.starts_with("t3_preview_")
        || (route == "t3_queue" && !matches!(input["action"].as_str(), Some("list" | "read")))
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
                | "t3_thread_send_attachments"
                | "t3_thread_launch"
                | "t3_thread_configure"
                | "watch_pull_request"
                | "unwatch_pull_request"
                | "pull_request_create"
                | "pull_request_merge"
        )
}

fn nonblank_field(value: &Value, key: &str) -> bool {
    value[key]
        .as_str()
        .is_some_and(|value| !value.trim().is_empty())
}

pub fn thread_observation(limits: &Value, tool: &str, input: &Value) -> Option<&'static str> {
    let bound = |name: &str, default: u64| {
        limits[name]
            .as_u64()
            .filter(|limit| *limit > 0)
            .map_or(default, |limit| limit.min(default))
    };
    let list = tool == "t3_thread_list";
    let cap = if list {
        bound("list_limit", 25)
    } else {
        bound("read_limit", 20)
    };
    let invalid = !input["limit"]
        .as_u64()
        .is_some_and(|limit| (1..=cap).contains(&limit));
    let statuses = input["statuses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|status| !status.trim().is_empty());
    if invalid {
        Some("Set a positive limit within the configured thread observation bound.")
    } else if list && input["settled"] != false && !statuses {
        Some("Set settled to false or include a nonempty statuses filter.")
    } else if list
        && input["allProjects"] == true
        && !statuses
        && !nonblank_field(input, "titleContains")
    {
        Some("Filter all-project searches by title or status.")
    } else if list && input["includeSubagents"] == true && !nonblank_field(input, "projectId") {
        Some("Set a project ID when including subagents.")
    } else if !list
        && input["runLimit"]
            .as_f64()
            .is_some_and(|limit| limit > bound("run_limit", 3) as f64)
    {
        Some("Reduce runLimit to the configured thread observation bound.")
    } else {
        None
    }
}

pub fn protected_branch(reference: &str) -> bool {
    matches!(
        reference.strip_prefix("refs/heads/").unwrap_or(reference),
        "main" | "master"
    )
}

pub fn sensitive_jq(filter: &str) -> bool {
    let mut chars = filter.char_indices().peekable();
    let mut previous = '\0';
    while let Some((offset, character)) = chars.next() {
        if character == '"' {
            while let Some((_, part)) = chars.next() {
                if part == '\\' {
                    chars.next();
                } else if part == '"' {
                    break;
                }
            }
        } else if character == '$' {
            let rest = filter[offset + 1..].trim_start();
            if ["ENV", "__loc__", "__prog_args"].iter().any(|name| {
                rest.strip_prefix(*name).is_some_and(|suffix| {
                    !suffix.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
                })
            }) {
                return true;
            }
        } else if (character.is_ascii_alphabetic() || character == '_')
            && !(previous.is_ascii_alphanumeric() || matches!(previous, '_' | '.' | '$'))
        {
            let word = filter[offset..]
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap_or_default();
            let field = filter[..offset].trim_end().ends_with('{')
                && filter[offset + word.len()..].trim_start().starts_with('}');
            if !field
                && matches!(
                    word,
                    "env"
                        | "input"
                        | "inputs"
                        | "debug"
                        | "stderr"
                        | "input_filename"
                        | "input_line_number"
                        | "halt_error"
                        | "halt"
                        | "import"
                        | "include"
                        | "get_search_list"
                )
            {
                return true;
            }
        }
        previous = character;
    }
    false
}

/// A registered job can be considered for admission only when the adapter can
/// establish a single foreground invocation in a supported native shell.
pub fn eligible_one_shot(
    standalone: bool,
    posix: bool,
    harness: &str,
    native_worker: bool,
    foreground: bool,
    literal_command: bool,
) -> bool {
    standalone && posix && harness != "copilot" && !native_worker && foreground && literal_command
}

pub fn background_question_rules(active: Option<bool>) -> &'static [(Check, &'static str)] {
    match active {
        Some(false) => &[],
        Some(true) => &[(
            Check::AntigravityAskQuestion,
            "End your turn and ask after active delegated work or the watched pull request finishes.",
        )],
        None => &[
            (Check::PolicyError, "The background work state could not be read."),
            (
                Check::AntigravityAskQuestion,
                "Could not verify whether background work can interrupt this question.",
            ),
        ],
    }
}
