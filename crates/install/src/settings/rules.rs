use super::yaml::{self, Mark, Node, Syntax};
use super::{
    absolute, home, personal_file_identity, read_bounded_from, same_file, trusted_text,
    user_config_file, workbench_state, FileIdentity,
};
use policy::{
    builtins,
    compat::{
        self, compiled_inbox_mode, configured_action, configured_fact, effective_thread_limit,
        evaluate_configured, evaluate_demo_fixture, normalize_fact, normalize_facts,
        ConfiguredEffect as Decision, ConfiguredRule, Fact, PersonalConflict, THREAD_LIMITS,
    },
    engine::Effect,
};
use serde::Serialize;
use serde_json::{json, Value as Json};
use serde_yaml::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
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
    let mut rules: Vec<InventoryRule> = Vec::new();
    let policy = std::cell::OnceCell::new();
    for rule in builtins::inventory() {
        let rule_id = rule.id;
        if id.is_some_and(|id| id != rule_id) {
            continue;
        }
        let supported_mode = match rule.effect {
            Effect::Allow => "allow",
            Effect::Deny => "deny",
            Effect::Ask => "ask",
            Effect::Warn => "advisory",
            Effect::Rewrite => "rewrite",
        };
        let mode = match (rule_id, rule.effect) {
            ("chief-inbox", Effect::Warn) | ("github-polling", _) | ("configured-rule", _) => {
                let base = policy.get_or_init(|| compiled_base_policy(&home));
                Some(match base {
                    Err(cause) => Err(*cause),
                    Ok(base) if rule_id == "chief-inbox" => compiled_inbox_mode(base),
                    Ok(base) if rule_id == "github-polling" => {
                        Ok(if builtins::github_polling_enabled(base) {
                            "advisory"
                        } else {
                            "off"
                        })
                    }
                    Ok(base) => builtins::LiveRules::load(base.get("rule_mode"), base.get("rules"))
                        .map(|rules| {
                            if rules.is_some() {
                                "enforce"
                            } else {
                                "preview"
                            }
                        }),
                })
            }
            _ => None,
        };
        let mode_source = mode.map(|_| "workers.json (base.policy)");
        let (effective_mode, cause) = match mode {
            None => (supported_mode.into(), None),
            Some(Ok(mode)) => (mode.into(), None),
            Some(Err(cause)) => ("unknown".into(), Some(cause)),
        };
        let check = Check {
            scope: rule.scope.into(),
            supported_mode: supported_mode.into(),
            mode_source,
            effective_mode,
            cause,
            expected_effect: rule.description.into(),
        };
        if let Some(rule) = rules.iter_mut().find(|rule| rule.id == rule_id) {
            rule.checks.push(check);
        } else {
            rules.push(InventoryRule {
                id: rule_id.into(),
                origin: "policy::builtins",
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

fn compiled_base_policy(home: &Path) -> Result<Json, &'static str> {
    let file = workbench_state(home).join("workers.json");
    let text = trusted_text(&file, home, 10 * 1024 * 1024)
        .map_err(|_| "Compiled workers.json could not be read safely.")?
        .ok_or("Compiled workers.json is missing.")?;
    let config: Json =
        serde_json::from_str(&text).map_err(|_| "Compiled workers.json contains invalid JSON.")?;
    let base = &config["base"]["policy"];
    if !base.is_object() {
        return Err("Compiled workers.json has no valid base policy.");
    }
    Ok(base.clone())
}

const RULE_FIELDS: &[&str] = &["id", "action", "when", "decide", "reason"];

pub(super) struct Origin {
    layer: &'static str,
    file: PathBuf,
    mark: Mark,
}

impl Origin {
    fn location(&self) -> String {
        self.mark.location(&self.file)
    }
}

pub(super) type Rule = ConfiguredRule<Origin>;

pub(super) fn compiled_rules(rules: &[Rule]) -> Vec<Json> {
    rules
        .iter()
        .map(|rule| {
            let when: serde_json::Map<_, _> = rule
                .conditions
                .iter()
                .map(|(name, choices)| {
                    let mut values = choices.iter().map(|value| match value {
                        Fact::Flag(flag) => Json::Bool(*flag),
                        Fact::Label(label) => Json::String(label.clone()),
                    });
                    let value = if choices.len() == 1 {
                        values.next().unwrap()
                    } else {
                        Json::Array(values.collect())
                    };
                    (name.clone(), value)
                })
                .collect();
            json!({
                "id": rule.id,
                "action": rule.action,
                "when": when,
                "decide": rule.decision.to_string(),
                "reason": rule.reason,
            })
        })
        .collect()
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
    if !configured_action(action) {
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
        if !configured_fact(action, name) {
            return Err(format!(
                "{}: unknown condition fact {name}",
                mark.location(file)
            ));
        }
        let choices = value.list().unwrap_or(std::slice::from_ref(value));
        let mut allowed = BTreeSet::new();
        for choice in choices {
            let value =
                serde_json::to_value(choice.value(file)?).map_err(|_| "invalid condition value")?;
            allowed.insert(normalize_fact(action, name, &value).ok_or_else(|| {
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
    compat::compose_personal(upstream, personal).map_err(|conflict| match conflict {
        PersonalConflict::ChangedConditions(origin) => format!(
            "{}: personal rule must preserve its action and conditions",
            origin.location()
        ),
        PersonalConflict::WeakerDecision(origin) => format!(
            "{}: decision weaker than the upstream rule",
            origin.location()
        ),
    })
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
        normalize_facts(action, facts)?
    };

    let home = home(explicit_home)?;
    let user_file = user_config_file(&home, explicit_home.is_some())?;
    let root = worktree_root(Path::new(repo))?;
    let cwd = absolute(Path::new(repo))?;
    let (policy, mut rules) = if demo {
        (
            Json::Null,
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
        (
            serde_json::to_value(&effective.config["policy"])
                .map_err(|_| "could not serialize effective policy")?,
            effective.rules,
        )
    };

    if let Some(root) = root {
        let excluded = personal_file_identity(&user_file);
        let usage = if demo {
            RepositoryUse::Demo
        } else {
            RepositoryUse::Preview
        };
        apply_repository(&root, excluded.as_slice(), &policy, &mut rules, usage)?;
    }
    if demo {
        if let Some(rule) = evaluate_demo_fixture(action, &rules) {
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

    let result = evaluate_configured(action, &parsed_facts, &rules);
    let decision = result.decision;
    let (effect, reason) = result.preview_effect();
    println!("Action: {action}\nDecision: {decision}\nEffect: {effect}");
    if let Some(reason) = reason {
        println!("Effect reason: {reason}");
    }
    for rule in result.matching {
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

const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn regular_entry(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_file() || metadata.is_dir()
}

#[cfg(unix)]
fn open_repository_file(file: &Path) -> io::Result<fs::File> {
    use std::{
        ffi::CString,
        os::fd::{AsRawFd, FromRawFd},
        os::unix::ffi::OsStrExt,
    };

    let open_child = |dir: &fs::File, name: &std::ffi::OsStr, flags| {
        let name = CString::new(name.as_bytes())?;
        // SAFETY: the parent is a live descriptor and name is NUL-terminated.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat succeeded and returned a fresh descriptor.
        Ok(unsafe { fs::File::from_raw_fd(fd) })
    };

    // Discovery provides a canonical absolute path. Pin each directory as it
    // is opened so concurrent symlink changes cannot redirect the source read.
    let mut dir = fs::File::open("/")?;
    let flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW;
    for part in file.parent().unwrap().components().skip(1) {
        dir = open_child(&dir, part.as_os_str(), flags | libc::O_DIRECTORY)?;
    }
    open_child(
        &dir,
        file.file_name().unwrap(),
        flags | libc::O_NONBLOCK | libc::O_NOCTTY,
    )
}

#[cfg(not(unix))]
fn open_repository_file(file: &Path) -> io::Result<fs::File> {
    for dir in file.ancestors().skip(1).take_while(|dir| dir.is_absolute()) {
        let metadata = fs::symlink_metadata(dir)?;
        if !metadata.is_dir() || !regular_entry(&metadata) {
            return Err(io::Error::other("unsafe repository directory"));
        }
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let descriptor = options.open(file)?;
    let metadata = descriptor.metadata()?;
    if !metadata.is_file() || !regular_entry(&metadata) {
        return Err(io::Error::other("unsafe repository file"));
    }
    Ok(descriptor)
}

fn repository_source(
    file: &Path,
    excluded: &[FileIdentity],
    modern: bool,
) -> Result<Option<RepositoryLayer>, String> {
    let directory = file
        .parent()
        .ok_or("repository config has no parent directory")?;
    let parent = match fs::symlink_metadata(directory) {
        Ok(meta) if meta.is_dir() && regular_entry(&meta) => meta,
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
    let Some(source) = read_bounded_from(file, 64 * 1024, false, excluded, open_repository_file)?
    else {
        return Ok(None);
    };
    let current =
        fs::symlink_metadata(directory).map_err(|_| ".awb directory changed while opening")?;
    if !current.is_dir() || !regular_entry(&current) || !same_file(&parent, &current) {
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
                &THREAD_LIMITS.map(|(name, _)| name),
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum RepositoryUse {
    Preview,
    Demo,
    Live,
}

fn apply_repository(
    root: &Path,
    excluded: &[FileIdentity],
    policy: &Json,
    rules: &mut Vec<Rule>,
    usage: RepositoryUse,
) -> Result<Option<RepositoryLayer>, String> {
    let modern_file = root.join(".awb/config.yml");
    let legacy_file = root.join(".awb.yml");
    let modern = repository_source(&modern_file, excluded, true)?;
    let legacy = repository_source(&legacy_file, excluded, false)?;
    if let (Some(modern), Some(legacy)) = (&modern, &legacy) {
        if modern.comparable()? != legacy.comparable()? {
            return Err(format!(
                "{}: conflicting repository configuration with {}",
                modern_file.display(),
                legacy_file.display()
            ));
        }
    }
    let is_modern = modern.is_some();
    let is_legacy = legacy.is_some();
    let Some(layer) = modern.or(legacy) else {
        return Ok(None);
    };
    let file = &layer.file;
    for row in &layer.rows {
        let old = rules.iter_mut().find(|old| old.id == row.id);
        if let Some(old) = old {
            keys(&row.data, &["id", "decide"], file, "repository rule")?;
            let change = row.decision.compare(old.decision);
            if change.is_lt() {
                let location = row.decision_mark.location(file);
                return Err(if is_modern {
                    format!(
                        "{location}: repository rule cannot weaken {} to {}",
                        old.decision, row.decision
                    )
                } else {
                    format!("{location}: decision weaker than the upstream rule")
                });
            }
            if change.is_gt() {
                if usage == RepositoryUse::Demo {
                    old.reason = format!(
                        "repository policy tightens {} to {}",
                        old.decision, row.decision
                    );
                }
                old.tighten(
                    row.decision,
                    Origin {
                        layer: "repository",
                        file: file.clone(),
                        mark: row.decision_mark,
                    },
                );
            }
        } else {
            if !is_modern {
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
            let cap = effective_thread_limit(policy["thread_limits"][key].as_i64(), ceiling);
            if *limit > cap {
                return Err(format!(
                    "{}: policy.thread_limits.{key} exceeds the effective cap of {cap}",
                    mark.location(file)
                ));
            }
        }
    }
    if is_legacy && usage != RepositoryUse::Live {
        if is_modern {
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
    Ok(Some(layer))
}

fn repository_root(cwd: &Path) -> io::Result<Option<PathBuf>> {
    let mut candidate = cwd;
    let existing = loop {
        match fs::canonicalize(candidate) {
            Ok(path) if path.is_dir() => break path,
            Ok(_) if candidate == cwd => return Ok(None),
            Ok(_) => return Err(io::Error::other("unsafe workdir boundary")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                // Only peel missing names. An unresolved `..` or a dangling
                // link must not cause discovery in a different checkout.
                let Some((parent, name)) = candidate.parent().zip(candidate.file_name()) else {
                    return Err(error);
                };
                // Drop trailing separators and `.` so metadata sees the link itself.
                match fs::symlink_metadata(parent.join(name)) {
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Ok(_) => return Err(io::Error::other("unsafe workdir boundary")),
                    Err(error) => return Err(error),
                }
                candidate = if parent.as_os_str().is_empty() {
                    Path::new(".")
                } else {
                    parent
                };
            }
            Err(error) => return Err(error),
        }
    };
    for directory in existing.ancestors() {
        match fs::symlink_metadata(directory.join(".git")) {
            Ok(marker) if regular_entry(&marker) => return Ok(Some(directory.to_path_buf())),
            Ok(_) => return Err(io::Error::other("unsafe repository boundary")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(None)
}

pub(super) fn apply_repository_policy(
    policy: &mut Json,
    cwd: &Path,
    home: &Path,
    workers_home: Option<&Path>,
) -> Result<(), String> {
    let Some(root) =
        repository_root(cwd).map_err(|_| "could not locate repository policy safely")?
    else {
        return Ok(());
    };
    // Exclude personal settings in either home and at the AWB_HOME override.
    // Comparing file identity also excludes hardlinked aliases.
    let excluded: Vec<_> = [user_config_file(home, true), user_config_file(home, false)]
        .into_iter()
        .chain(workers_home.map(|home| user_config_file(home, true)))
        .filter_map(Result::ok)
        .filter_map(|file| personal_file_identity(&file))
        .collect();
    const INVALID_COMPILED: &str = "invalid compiled repository policy input";
    if !policy.is_object() {
        return Err(INVALID_COMPILED.into());
    }
    let mut rules = Vec::new();
    let mut ids = BTreeSet::new();
    if let Some(rows) = policy.get("rules") {
        for row in rows.as_array().ok_or(INVALID_COMPILED)? {
            let (rule, _) = compat::compiled_rule(row).ok_or(INVALID_COMPILED)?;
            if !ids.insert(rule.id.clone()) {
                return Err(INVALID_COMPILED.into());
            }
            rules.push(Rule {
                id: rule.id,
                action: rule.action,
                conditions: rule.conditions,
                decision: rule.decision,
                reason: rule.reason,
                origin: Origin {
                    layer: "compiled",
                    file: "compiled policy".into(),
                    mark: Mark::FIRST,
                },
                shadowed: Vec::new(),
            });
        }
    }
    let compiled_count = rules.len();
    let Some(layer) = apply_repository(&root, &excluded, policy, &mut rules, RepositoryUse::Live)
        .map_err(|_| "repository policy is invalid or unsafe")?
    else {
        return Ok(());
    };

    let thread_limits = THREAD_LIMITS.iter().filter_map(|(key, _)| {
        let (limit, _) = layer.limits.get(&format!("policy.thread_limits.{key}"))?;
        Some((*key, *limit))
    });
    let mut thread_limits = thread_limits.peekable();
    if thread_limits.peek().is_some()
        && policy
            .get("thread_limits")
            .is_some_and(|limits| !limits.is_object())
    {
        return Err(INVALID_COMPILED.into());
    }

    if rules.iter().any(|rule| rule.origin.layer == "repository") {
        // The matcher needs unique IDs and typed conditions. Raw IDs and
        // rationales for new repository rules stay in the dry run output.
        let mut ordinals = 1..;
        for rule in &mut rules[compiled_count..] {
            rule.id = ordinals
                .by_ref()
                .map(|n| format!("repository-rule-{n}"))
                .find(|id| !ids.contains(id))
                .unwrap();
            rule.reason = "Repository policy denies this action.".into();
        }
        policy["rules"] = Json::Array(compiled_rules(&rules));
    }
    for (key, limit) in thread_limits {
        policy["thread_limits"][key] = Json::from(limit);
    }
    Ok(())
}
