use super::yaml::{self, Mark, Node, Syntax};
use super::{
    absolute, home, read_bounded, same_file, trusted_text, user_config_file, valid_address,
    workbench_state,
};
use serde::Serialize;
use serde_json::Value as Json;
use serde_yaml::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const NOTICE: &str = "Dry run only: this result does not authorize or enforce an action.";
const TEST_HELP: &str =
    "Usage: awb rules test --action <name> --repo <path> [--facts <json-object>] [--show-origin]
       awb rules test --action <name> --fixture demo --repo <path>

Evaluate one action against the installed distributed rules, local user rules,
and optional .awb/config.yml at the supplied repository root. This is a dry run only.

Options:
  --action <name>   One exact harness-neutral action name
  --fixture demo    Use the built-in trusted demonstration user layer
  --repo <path>     Git worktree root containing the optional .awb/config.yml
  --facts <json>    Fact object for the typed rules (default: {})
  --show-origin     Show winning rule locations and their full shadow chains";
const INVENTORY_HELP: &str = "Usage: awb rules list [--json]
       awb rules show <id> [--json]
       awb rules test --action <name> --repo <path> [options]

List local policy rules or inspect one by ID. Add --json for structured output.
Use awb rules test --help for dry-run options.";

pub(super) fn run(args: &[String], explicit_home: Option<&Path>) -> i32 {
    let result = match args {
        [op, rest @ ..] if op == "test" => {
            return match dry_run(rest, explicit_home) {
                Ok(()) => 0,
                Err(error) => {
                    eprintln!("awb rules test: {error}\n\n{TEST_HELP}");
                    2
                }
            };
        }
        [] => {
            println!("{INVENTORY_HELP}");
            Ok(())
        }
        [op] if matches!(op.as_str(), "--help" | "-h" | "help") => {
            println!("{INVENTORY_HELP}");
            Ok(())
        }
        [op, rest @ ..] if matches!(op.as_str(), "list" | "show") => {
            inventory_command(op, rest, explicit_home)
        }
        _ => Err("invalid rules inventory arguments".into()),
    };
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("awb rules: {error}");
            2
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InventoryRule {
    id: String,
    origin: &'static str,
    checks: Vec<Check>,
    approval: &'static str,
    actual_outcome: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    scope: String,
    supported_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode_source: Option<&'static str>,
    effective_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cause: Option<&'static str>,
    expected_effect: String,
}

fn inventory_command(
    op: &str,
    args: &[String],
    explicit_home: Option<&Path>,
) -> Result<(), String> {
    let mut id = None;
    let mut json = false;
    let mut help = false;
    for arg in args {
        match arg.as_str() {
            "--json" if !json => json = true,
            "--help" | "-h" if !help => help = true,
            word if op == "show" && id.is_none() && !word.is_empty() && !word.starts_with('-') => {
                id = Some(word)
            }
            _ => return Err("invalid rules inventory arguments".into()),
        }
    }
    if help {
        println!("{INVENTORY_HELP}");
        return Ok(());
    }
    if op == "show" && id.is_none() {
        return Err("rules show requires one rule ID".into());
    }
    let home = home(explicit_home)?;
    // Metadata from rules-inventory.mjs. Compiled state supplies only the inbox mode.
    let catalog: Vec<(String, String, String, String)> =
        serde_json::from_str(include_str!("inventory.json"))
            .map_err(|_| "invalid bundled policy inventory")?;
    let mut rules: Vec<InventoryRule> = Vec::new();
    for (rule_id, scope, supported_mode, expected_effect) in catalog {
        if id.is_some_and(|id| id != rule_id) {
            continue;
        }
        let (mode_source, effective_mode, cause) = if rule_id == "chief-inbox" {
            match inbox_mode(&home) {
                Ok(mode) => (Some("workers.json (base.policy)"), mode.into(), None),
                Err(cause) => (
                    Some("workers.json (base.policy)"),
                    "unknown".into(),
                    Some(cause),
                ),
            }
        } else {
            (None, supported_mode.clone(), None)
        };
        let check = Check {
            scope,
            supported_mode,
            mode_source,
            effective_mode,
            cause,
            expected_effect,
        };
        if let Some(rule) = rules.iter_mut().find(|rule| rule.id == rule_id) {
            rule.checks.push(check);
        } else {
            rules.push(InventoryRule {
                id: rule_id,
                origin: "policy-hook.mjs",
                checks: vec![check],
                approval: "unknown",
                actual_outcome: "unknown",
            });
        }
    }
    if rules.is_empty() {
        return Err("unknown rule ID. Run awb rules list for available IDs.".into());
    }
    if json {
        let output = if id.is_some() {
            serde_json::to_string_pretty(&rules[0])
        } else {
            serde_json::to_string_pretty(&rules)
        };
        println!("{}", output.map_err(|_| "could not serialize inventory")?);
    } else {
        for rule in rules {
            println!("{} (origin: {})", rule.id, rule.origin);
            for check in rule.checks {
                println!(
                    "  {} — supported {}, effective {}",
                    check.scope, check.supported_mode, check.effective_mode
                );
                if let Some(source) = check.mode_source {
                    if let Some(cause) = check.cause {
                        println!("    Mode source: {source} ({cause})");
                    } else {
                        println!("    Mode source: {source}");
                    }
                }
                println!("    Expected effect: {}", check.expected_effect);
            }
            println!(
                "  Approval: {}. Actual outcome: {}.",
                rule.approval, rule.actual_outcome
            );
        }
    }
    Ok(())
}

fn inbox_mode(home: &Path) -> Result<&'static str, &'static str> {
    fn address(value: &Json) -> Option<(&str, &str)> {
        if value.as_object()?.len() != 2 {
            return None;
        }
        let environment = value["environment"].as_str()?;
        let thread = value["thread"].as_str()?;
        valid_address(environment, thread).then_some((environment, thread))
    }

    let file = workbench_state(home).join("workers.json");
    let text = trusted_text(&file, home, 10 * 1024 * 1024)
        .map_err(|_| "Compiled workers.json could not be read safely.")?
        .ok_or("Compiled workers.json is missing.")?;
    let config: Json =
        serde_json::from_str(&text).map_err(|_| "Compiled workers.json contains invalid JSON.")?;
    let policy = config["base"]["policy"]
        .as_object()
        .ok_or("Compiled workers.json has no valid base policy.")?;
    let chief = policy
        .get("chief_pm")
        .map(|value| {
            address(value).ok_or(
                "Compiled workers.json has an invalid inbox destination in base.policy.chief_pm.",
            )
        })
        .transpose()?;
    if let Some(intake) = policy
        .get("inbox_intake")
        .filter(|value| value.as_bool() != Some(false))
    {
        if intake
            .as_object()
            .is_none_or(|map| map.len() != 1 || !map.contains_key("coordinator"))
        {
            return Err("Compiled workers.json has an invalid base.policy.inbox_intake shape.");
        }
        let coordinator = address(&intake["coordinator"])
            .ok_or("Compiled workers.json has an invalid inbox destination in base.policy.inbox_intake.coordinator.")?;
        let chief =
            chief.ok_or("Compiled workers.json enables inbox intake without a Chief address.")?;
        if chief == coordinator {
            return Err(
                "Compiled workers.json uses the same address for the Chief and Coordinator.",
            );
        }
    }
    Ok(if chief.is_some() {
        "advisory"
    } else {
        "inactive"
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Decision {
    Allow,
    Ask,
    Deny,
}

impl Decision {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "allow" => Some(Self::Allow),
            "ask" => Some(Self::Ask),
            "deny" => Some(Self::Deny),
            _ => None,
        }
    }
}

impl std::fmt::Display for Decision {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Allow => "allow",
            Self::Ask => "ask",
            Self::Deny => "deny",
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Fact {
    Flag(bool),
    Label(String),
}

enum Domain {
    Flag,
    Labels(&'static [&'static str]),
}

impl Domain {
    fn read(&self, value: &Json) -> Option<Fact> {
        match self {
            Self::Flag => value.as_bool().map(Fact::Flag),
            Self::Labels(labels) => value
                .as_str()
                .filter(|label| labels.contains(label))
                .map(|label| Fact::Label(label.into())),
        }
    }
}

fn fact_domain(action: &str, fact: &str) -> Option<Domain> {
    Some(match (action, fact) {
        (
            "inbox.send",
            "toChief" | "intakeEnabled" | "hasFinalFooter" | "hasChiefReference" | "hasValidEta",
        ) => Domain::Flag,
        ("inbox.send", "messageKind") => Domain::Labels(&[
            "decision-request",
            "blocked",
            "alert",
            "result",
            "status",
            "eta",
            "progress",
            "ack",
            "other",
        ]),
        ("inbox.send" | "schedule.write", "senderRole") => Domain::Labels(&["manager", "worker"]),
        ("inbox.send", "sendMode") => Domain::Labels(&["auto", "queue", "steer", "restart"]),
        ("schedule.write", "scheduleOperation") => Domain::Labels(&["create", "update", "pause"]),
        _ => return None,
    })
}

const RULE_FIELDS: &[&str] = &["id", "action", "when", "decide", "reason"];

#[derive(Clone)]
struct Origin {
    layer: &'static str,
    file: PathBuf,
    mark: Mark,
}

impl Origin {
    fn location(&self) -> String {
        self.mark.location(&self.file)
    }
}

#[derive(Clone)]
pub(super) struct Rule {
    id: String,
    action: String,
    conditions: BTreeMap<String, BTreeSet<Fact>>,
    decision: Decision,
    reason: String,
    origin: Origin,
    shadowed: Vec<(Decision, Origin)>,
}

fn nonblank(node: &Node) -> Option<&str> {
    node.text().filter(|text| !text.trim().is_empty())
}

fn required_text<'a>(node: &'a Node, key: &str, file: &Path) -> Result<&'a str, String> {
    let field = node.get(key).unwrap_or(node);
    if let Some(text) = node.get(key).and_then(nonblank) {
        return Ok(text);
    }
    Err(format!(
        "{}: {key} must be a nonblank string",
        field.mark.location(file)
    ))
}

fn keys(node: &Node, allowed: &[&str], file: &Path, label: &str) -> Result<(), String> {
    let entries = node
        .entries()
        .ok_or_else(|| format!("{}: {label} must be a mapping", node.mark.location(file)))?;
    for (key, mark, _) in entries {
        if !allowed.contains(&key.as_str()) {
            let reason = match key.as_str() {
                "extends" | "include" | "includes" => "includes and inheritance are not supported",
                "exceptions" => "exceptions are not supported in repository configuration",
                _ => "is not allowed in this scope",
            };
            return Err(format!("{}: {label} {reason}", mark.location(file)));
        }
    }
    Ok(())
}

fn typed_rule(node: &Node, origin: Origin) -> Result<Rule, String> {
    let file = &origin.file;
    keys(node, RULE_FIELDS, file, "policy.rules entry")?;
    let id = required_text(node, "id", file)?;
    let action = required_text(node, "action", file)?;
    if !matches!(action, "inbox.send" | "schedule.write") {
        return Err(format!("{}: unknown action in rule", origin.location()));
    }
    let decision = required_text(node, "decide", file)?;
    let decision = Decision::parse(decision).ok_or_else(|| {
        format!(
            "{}: policy.rules decision must be allow, ask, or deny",
            origin.location()
        )
    })?;
    let reason = required_text(node, "reason", file)?;
    let when = node
        .get("when")
        .and_then(Node::entries)
        .filter(|entries| !entries.is_empty())
        .ok_or_else(|| {
            format!(
                "{}: rule when must be a nonempty mapping",
                origin.location()
            )
        })?;
    let mut conditions = BTreeMap::new();
    for (name, mark, value) in when {
        let domain = fact_domain(action, name)
            .ok_or_else(|| format!("{}: unknown condition fact {name}", mark.location(file)))?;
        let choices = value.list().unwrap_or(std::slice::from_ref(value));
        let mut allowed = BTreeSet::new();
        for choice in choices {
            let value =
                serde_json::to_value(choice.value(file)?).map_err(|_| "invalid condition value")?;
            allowed.insert(domain.read(&value).ok_or_else(|| {
                format!(
                    "{}: invalid condition value for {name}",
                    choice.mark.location(file)
                )
            })?);
        }
        if allowed.is_empty() {
            return Err(format!(
                "{}: invalid condition value for {name}",
                value.mark.location(file)
            ));
        }
        conditions.insert(name.clone(), allowed);
    }
    Ok(Rule {
        id: id.into(),
        action: action.into(),
        conditions,
        decision,
        reason: reason.into(),
        origin,
        shadowed: Vec::new(),
    })
}

pub(super) fn source_rules(
    node: &Node,
    file: &Path,
    layer: &'static str,
) -> Result<Vec<Rule>, String> {
    let Some(list) = node.get("policy").and_then(|policy| policy.get("rules")) else {
        return Ok(Vec::new());
    };
    let rows = list
        .list()
        .ok_or_else(|| format!("{}: policy.rules must be a list", list.mark.location(file)))?;
    let mut ids = BTreeSet::new();
    let mut rules = Vec::new();
    for row in rows {
        let origin = Origin {
            layer,
            file: file.into(),
            mark: row.mark,
        };
        let rule = typed_rule(row, origin)?;
        if !ids.insert(rule.id.clone()) {
            return Err(format!("{}: duplicate rule ID", rule.origin.location()));
        }
        rules.push(rule);
    }
    Ok(rules)
}

pub(super) fn compose_personal(
    upstream: &mut Vec<Rule>,
    personal: Vec<Rule>,
) -> Result<(), String> {
    for mut rule in personal {
        if let Some(old) = upstream.iter_mut().find(|old| old.id == rule.id) {
            if old.action != rule.action || old.conditions != rule.conditions {
                return Err(format!(
                    "{}: personal rule must preserve its action and conditions",
                    rule.origin.location()
                ));
            }
            if rule.decision < old.decision {
                return Err(format!(
                    "{}: decision weaker than the upstream rule",
                    rule.origin.location()
                ));
            }
            if rule.decision > old.decision {
                rule.shadowed = std::mem::take(&mut old.shadowed);
                rule.shadowed.insert(0, (old.decision, old.origin.clone()));
                *old = rule;
            }
        } else {
            upstream.push(rule);
        }
    }
    Ok(())
}

fn dry_run(args: &[String], explicit_home: Option<&Path>) -> Result<(), String> {
    if args == ["--help"] || args == ["-h"] {
        println!("{TEST_HELP}");
        return Ok(());
    }
    let mut options = BTreeMap::new();
    let mut show_origin = false;
    let mut args = args.iter().map(String::as_str);
    while let Some(flag) = args.next() {
        if flag == "--show-origin" {
            if std::mem::replace(&mut show_origin, true) {
                return Err(format!("{flag} may be supplied only once"));
            }
            continue;
        }
        if !matches!(flag, "--action" | "--repo" | "--fixture" | "--facts") {
            return Err("unknown option".into());
        }
        if options.contains_key(flag) {
            return Err(format!("{flag} may be supplied only once"));
        }
        let value = args
            .next()
            .filter(|value| !value.is_empty() && !value.starts_with("--"))
            .ok_or_else(|| format!("{flag} requires a value"))?;
        options.insert(flag, value);
    }
    let action = *options.get("--action").ok_or("--action is required")?;
    let repo = *options.get("--repo").ok_or("--repo is required")?;
    let demo = match options.get("--fixture") {
        Some(&"demo") if !show_origin && !options.contains_key("--facts") => true,
        Some(&"demo") => return Err("--facts and --show-origin apply only to typed rules".into()),
        Some(_) => return Err("--fixture must be demo".into()),
        None => false,
    };
    let facts: Json = serde_json::from_str(options.get("--facts").copied().unwrap_or("{}"))
        .map_err(|_| "--facts must contain a JSON object")?;
    let facts = facts.as_object().ok_or("facts must be a record")?;
    let parsed_facts = if demo {
        BTreeMap::new()
    } else {
        if !matches!(action, "inbox.send" | "schedule.write") {
            return Err("unknown action".into());
        }
        let mut parsed = BTreeMap::new();
        for (name, value) in facts {
            let domain = fact_domain(action, name).ok_or_else(|| format!("unknown fact {name}"))?;
            let value = domain
                .read(value)
                .ok_or_else(|| format!("invalid value for fact {name}"))?;
            parsed.insert(name.clone(), value);
        }
        parsed
    };

    let home = home(explicit_home)?;
    let user_file = user_config_file(&home, explicit_home.is_some())?;
    let root = worktree_root(Path::new(repo))?;
    let cwd = absolute(Path::new(repo))?;
    let (policy, mut rules) = if demo {
        (
            Value::Null,
            vec![Rule {
                id: "demo-worker-dispatch".into(),
                action: "worker.dispatch".into(),
                conditions: BTreeMap::new(),
                decision: Decision::Ask,
                reason: "user layer".into(),
                origin: Origin {
                    layer: "personal",
                    file: "built-in demo user layer".into(),
                    mark: Mark::FIRST,
                },
                shadowed: Vec::new(),
            }],
        )
    } else {
        let effective = super::workers::effective(&home, &user_file, &cwd)?;
        (effective.config["policy"].clone(), effective.rules)
    };

    if let Some(root) = root {
        apply_repository(&root, &user_file, &policy, &mut rules, demo)?;
    }
    if demo {
        if let Some(rule) =
            rules
                .iter()
                .filter(|rule| rule.action == action)
                .fold(None::<&Rule>, |best, rule| match best {
                    Some(best) if best.decision >= rule.decision => Some(best),
                    _ => Some(rule),
                })
        {
            println!(
                "Action: {action}\nDecision: {}\nRule: {}\nRationale: {}",
                rule.decision, rule.id, rule.reason
            );
            println!("Origin: {}", rule.origin.location());
            for (decision, origin) in &rule.shadowed {
                println!("Shadowed: {decision} from {}", origin.location());
            }
            println!("{NOTICE}");
        } else {
            println!(
                "Unmatched action: {} (no rule in fixture 'demo')",
                Json::String(action.into())
            );
        }
        return Ok(());
    }

    let mut decision = Decision::Allow;
    let mut unresolved = Decision::Allow;
    let mut matches = Vec::new();
    for rule in rules.iter().filter(|rule| rule.action == action) {
        if rule.conditions.iter().any(|(name, choices)| {
            parsed_facts
                .get(name)
                .is_some_and(|value| !choices.contains(value))
        }) {
            continue;
        }
        if rule
            .conditions
            .keys()
            .any(|name| !parsed_facts.contains_key(name))
        {
            unresolved = unresolved.max(rule.decision);
            continue;
        }
        if rule.decision > decision {
            decision = rule.decision;
            matches.clear();
        }
        if rule.decision == decision {
            matches.push(rule);
        }
    }
    let (effect, reason) = if unresolved > decision {
        (
            "unenforced",
            Some("Required facts are unavailable. The existing guard applies."),
        )
    } else {
        match decision {
            Decision::Allow => (
                "keep-guard",
                Some("Rules-layer allow grants no authority. The existing guard applies."),
            ),
            Decision::Ask => (
                "unenforced",
                Some("Human prompt delivery is unproven. The existing guard applies."),
            ),
            Decision::Deny => ("deny", None),
        }
    };
    println!("Action: {action}\nDecision: {decision}\nEffect: {effect}");
    if let Some(reason) = reason {
        println!("Effect reason: {reason}");
    }
    for rule in matches {
        println!("Rule: {}\nRationale: {}", rule.id, rule.reason);
        if show_origin {
            println!("Origin: {} {}", rule.origin.layer, rule.origin.location());
            for (decision, origin) in &rule.shadowed {
                println!(
                    "Shadowed: {decision} from {} {}",
                    origin.layer,
                    origin.location()
                );
            }
        }
    }
    println!("{NOTICE}");
    Ok(())
}

fn worktree_root(path: &Path) -> Result<Option<PathBuf>, String> {
    let requested = fs::canonicalize(path)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or("repositoryRoot must name an existing Git worktree directory")?;
    let mut git = Command::new("git");
    git.current_dir(&requested)
        .args(["rev-parse", "--show-toplevel"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for name in [
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CEILING_DIRECTORIES",
        "GIT_COMMON_DIR",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_DIR",
        "GIT_DISCOVERY_ACROSS_FILESYSTEM",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_WORK_TREE",
    ] {
        git.env_remove(name);
    }
    let mut child = git
        .spawn()
        .map_err(|_| "repositoryRoot must name a Git worktree")?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if child
            .try_wait()
            .map_err(|_| "could not discover Git worktree")?
            .is_some()
        {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            eprintln!("warning: Git discovery timed out. The repository layer was skipped.");
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(10));
    }
    let output = child
        .wait_with_output()
        .map_err(|_| "could not discover Git worktree")?;
    if !output.status.success() {
        return Err("repositoryRoot must name a Git worktree".into());
    }
    let reported = String::from_utf8(output.stdout)
        .map_err(|_| "could not resolve the canonical Git worktree root")?;
    let root = fs::canonicalize(reported.trim_end_matches(['\r', '\n']))
        .map_err(|_| "could not resolve the canonical Git worktree root")?;
    if requested != root {
        return Err("repositoryRoot must be the canonical Git worktree root".into());
    }
    Ok(Some(root))
}

struct RepositoryLayer {
    file: PathBuf,
    rows: Vec<RepositoryRule>,
    limits: BTreeMap<String, (i64, Mark)>,
}

struct RepositoryRule {
    id: String,
    id_mark: Mark,
    decision: Decision,
    decision_mark: Mark,
    data: Node,
}

impl RepositoryLayer {
    fn comparable(&self) -> Result<(BTreeMap<&str, Value>, BTreeMap<&str, i64>), String> {
        let rules = self
            .rows
            .iter()
            .map(|row| Ok((row.id.as_str(), row.data.value(&self.file)?)))
            .collect::<Result<_, String>>()?;
        let limits = self
            .limits
            .iter()
            .map(|(key, (limit, _))| (key.as_str(), *limit))
            .collect();
        Ok((rules, limits))
    }
}

const THREAD_LIMITS: [(&str, i64); 3] = [("list_limit", 25), ("read_limit", 20), ("run_limit", 3)];
const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn repository_source(
    file: &Path,
    user_file: &Path,
    modern: bool,
) -> Result<Option<RepositoryLayer>, String> {
    if let (Ok(user), Ok(repo)) = (fs::metadata(user_file), fs::metadata(file)) {
        if same_file(&user, &repo) {
            return Ok(None);
        }
    }
    let directory = file
        .parent()
        .ok_or("repository config has no parent directory")?;
    let parent = match fs::symlink_metadata(directory) {
        Ok(meta) if meta.is_dir() => meta,
        Ok(_) => {
            return Err(format!(
                "{}: .awb must be a directory without symlinks",
                file.display()
            ))
        }
        Err(error) if modern && error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(format!(
                "{}: could not inspect repository config directory",
                file.display()
            ))
        }
    };
    let Some(source) = read_bounded(file, 64 * 1024, false)? else {
        return Ok(None);
    };
    let current =
        fs::symlink_metadata(directory).map_err(|_| ".awb directory changed while opening")?;
    if !current.is_dir() || !same_file(&parent, &current) {
        return Err(".awb directory changed while opening".into());
    }
    let version = if modern { 3 } else { 1 };
    let syntax = if modern {
        Syntax::Repository
    } else {
        Syntax::LegacyRepository
    };
    let root = yaml::parse(&source, file, syntax)?;
    let root_keys = if modern {
        &["version", "policy"][..]
    } else {
        &["version", "policy", "rules"][..]
    };
    keys(&root, root_keys, file, "configuration")?;
    if root.get("version").and_then(Node::integer) != Some(version) {
        let mark = root.get("version").unwrap_or(&root).mark;
        return Err(format!(
            "{}: version must be {version}",
            mark.location(file)
        ));
    }
    let policy = root.get("policy");
    let mut limits = BTreeMap::new();
    if let Some(policy) = policy {
        let policy_keys = if modern {
            &["rules", "max_auto_rework", "thread_limits"][..]
        } else {
            &["max_auto_rework"][..]
        };
        keys(policy, policy_keys, file, "policy")?;
        if let Some(limit) = policy.get("max_auto_rework") {
            limits.insert(
                "policy.max_auto_rework".into(),
                (
                    repository_limit(limit, 0, "policy.max_auto_rework", file)?,
                    limit.mark,
                ),
            );
        }
        if let Some(threads) = policy.get("thread_limits") {
            keys(
                threads,
                &["list_limit", "read_limit", "run_limit"],
                file,
                "policy.thread_limits",
            )?;
            for (key, _, limit) in threads.entries().unwrap_or_default() {
                let name = format!("policy.thread_limits.{key}");
                let number = repository_limit(limit, 1, &name, file)?;
                limits.insert(name, (number, limit.mark));
            }
        }
    }
    let list = if modern {
        policy.and_then(|policy| policy.get("rules"))
    } else {
        root.get("rules")
    };
    let mut rows = Vec::new();
    let mut ids = BTreeSet::new();
    if let Some(list) = list {
        let items = list
            .list()
            .ok_or_else(|| format!("{}: rules must be a list", list.mark.location(file)))?;
        for item in items {
            keys(
                item,
                if modern {
                    RULE_FIELDS
                } else {
                    &["id", "decide"]
                },
                file,
                "repository rule",
            )?;
            let id = required_text(item, "id", file)?;
            let id_mark = item.get("id").unwrap().mark;
            if !ids.insert(id) {
                return Err(format!("{}: duplicate rule id", id_mark.location(file)));
            }
            let value = required_text(item, "decide", file)?;
            let decision_mark = item.get("decide").unwrap().mark;
            let decision = Decision::parse(value).ok_or_else(|| {
                format!(
                    "{}: rule decide must be allow, ask, or deny",
                    decision_mark.location(file)
                )
            })?;
            rows.push(RepositoryRule {
                id: id.into(),
                id_mark,
                decision,
                decision_mark,
                data: item.clone(),
            });
        }
    }
    Ok(Some(RepositoryLayer {
        file: file.into(),
        rows,
        limits,
    }))
}

fn repository_limit(node: &Node, min: i64, key: &str, file: &Path) -> Result<i64, String> {
    node.integer()
        .filter(|value| (min..=SAFE_INTEGER).contains(value))
        .ok_or_else(|| {
            let bound = if min == 0 { "nonnegative" } else { "positive" };
            format!(
                "{}: {key} must be a {bound} safe integer",
                node.mark.location(file)
            )
        })
}

fn apply_repository(
    root: &Path,
    user_file: &Path,
    policy: &Value,
    rules: &mut Vec<Rule>,
    demo: bool,
) -> Result<(), String> {
    let modern_file = root.join(".awb/config.yml");
    let legacy_file = root.join(".awb.yml");
    let modern = repository_source(&modern_file, user_file, true)?;
    let legacy = repository_source(&legacy_file, user_file, false)?;
    if let (Some(modern), Some(legacy)) = (&modern, &legacy) {
        if modern.comparable()? != legacy.comparable()? {
            return Err(format!(
                "{}: conflicting repository configuration with {}",
                modern_file.display(),
                legacy_file.display()
            ));
        }
    }
    let Some(layer) = modern.as_ref().or(legacy.as_ref()) else {
        return Ok(());
    };
    let file = &layer.file;
    for row in &layer.rows {
        let old = rules.iter_mut().find(|old| old.id == row.id);
        if let Some(old) = old {
            keys(&row.data, &["id", "decide"], file, "repository rule")?;
            if row.decision < old.decision {
                let location = row.decision_mark.location(file);
                return Err(if modern.is_some() {
                    format!(
                        "{location}: repository rule cannot weaken {} to {}",
                        old.decision, row.decision
                    )
                } else {
                    format!("{location}: decision weaker than the upstream rule")
                });
            }
            if row.decision > old.decision {
                if demo {
                    old.reason = format!(
                        "repository policy tightens {} to {}",
                        old.decision, row.decision
                    );
                }
                old.shadowed.insert(0, (old.decision, old.origin.clone()));
                old.origin = Origin {
                    layer: "repository",
                    file: file.clone(),
                    mark: row.decision_mark,
                };
                old.decision = row.decision;
            }
        } else {
            if modern.is_none() {
                return Err(format!("{}: unknown rule id", row.id_mark.location(file)));
            }
            if row.decision != Decision::Deny {
                return Err(format!(
                    "{}: must be deny for a new repository rule",
                    row.decision_mark.location(file)
                ));
            }
            let origin = Origin {
                layer: "repository",
                file: file.clone(),
                mark: row.id_mark,
            };
            rules.push(typed_rule(&row.data, origin)?);
        }
    }
    if let Some((limit, mark)) = layer.limits.get("policy.max_auto_rework") {
        let location = mark.location(file);
        let cap = policy["max_auto_rework"].as_i64().ok_or_else(|| {
            format!("{location}: repository retry override requires an explicit user retry limit")
        })?;
        if *limit > cap {
            return Err(format!(
                "{location}: policy.max_auto_rework exceeds the effective cap of {cap}"
            ));
        }
    }
    for (key, ceiling) in THREAD_LIMITS {
        if let Some((limit, mark)) = layer.limits.get(&format!("policy.thread_limits.{key}")) {
            let cap = policy["thread_limits"][key]
                .as_i64()
                .unwrap_or(ceiling)
                .min(ceiling);
            if *limit > cap {
                return Err(format!(
                    "{}: policy.thread_limits.{key} exceeds the effective cap of {cap}",
                    mark.location(file)
                ));
            }
        }
    }
    if legacy.is_some() {
        if modern.is_some() {
            eprintln!(
                "warning: using {}; equivalent legacy repository configuration at {}",
                modern_file.display(),
                legacy_file.display()
            );
        } else {
            eprintln!(
                "warning: reading legacy repository configuration at {}; move it to {}",
                legacy_file.display(),
                modern_file.display()
            );
        }
    }
    Ok(())
}
