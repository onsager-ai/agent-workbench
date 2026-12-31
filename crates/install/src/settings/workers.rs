use super::rules::{self, Rule};
use super::yaml::{self, Syntax};
use super::{
    absolute, home, inspect_parents, owned, same_file, trusted_text, user_config_file,
    workbench_state,
};
use policy::compat::{
    valid_chief_route_id, valid_configured_address, valid_one_shot_host, valid_one_shot_id,
    THREAD_LIMITS,
};
use serde::Serialize;
use serde_yaml::{Mapping, Value};
use std::{
    collections::BTreeSet,
    env, fs, io,
    path::{Path, PathBuf},
};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const DISTRIBUTED: &str = include_str!("../../../../skills/orchestrate-harnesses/workers.yml");
const DISTRIBUTED_PATH: &str = "skills/orchestrate-harnesses/workers.yml";
const CONFIG_LIMIT: usize = 10 * 1024 * 1024;
const FRAGMENT_KEYS: &[&str] = &["schedules", "manager_threads", "manager_model_pairs"];
const BASE_KEYS: &[&str] = &["defaults", "tiers", "ladder", "policy", "routing"];
const PROFILE_KEYS: &[&str] = &["profiles", "profile", "select"];
const CONTEXT_INTEGERS: &[&str] = &[
    "max_tokens",
    "gateway_window",
    "codex_window",
    "codex_compact_tokens",
    "manager_window",
    "worker_window",
];

pub(super) struct Effective {
    pub(super) config: Value,
    pub(super) rules: Vec<Rule>,
}

pub(super) fn run(args: &[String], explicit_home: Option<&Path>) -> Result<(), String> {
    let mut cwd = None;
    let mut args = args.iter().map(String::as_str);
    while let Some(token) = args.next() {
        if cwd.is_some() {
            return Err("--cwd may be supplied only once".into());
        }
        let value = match token.split_once('=') {
            Some(("--cwd", value)) => Some(value),
            None if token == "--cwd" => args.next(),
            _ => return Err("workers accepts only --cwd and --home".into()),
        };
        cwd = Some(Path::new(
            value
                .filter(|value| !value.is_empty() && !value.starts_with("--"))
                .ok_or("--cwd requires a path")?,
        ));
    }
    let home = home(explicit_home)?;
    let file = user_config_file(&home, explicit_home.is_some())?;
    let cwd = absolute(cwd.unwrap_or(Path::new(".")))?;
    let result = effective(&home, &file, &cwd)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&result.config)
            .map_err(|_| "could not serialize Worker configuration")?
    );
    Ok(())
}

pub(super) fn bundle(home: &Path) -> Result<Vec<u8>, String> {
    let home = absolute(home)?;
    let file = user_config_file(&home, true)?;
    bundle_bytes(load(&home, &file, false, None)?.0)
}

pub(crate) fn migration_bundle(
    home: &Path,
    file: &Path,
    source: Option<&str>,
) -> Result<Vec<u8>, String> {
    bundle_bytes(load(home, file, false, Some(source))?.0)
}

fn bundle_bytes(bundle: WorkerBundle) -> Result<Vec<u8>, String> {
    let mut bytes =
        serde_json::to_vec_pretty(&bundle).map_err(|_| "could not serialize the Worker bundle")?;
    bytes.push(b'\n');
    Ok(bytes)
}

pub(super) fn effective(home: &Path, user_file: &Path, cwd: &Path) -> Result<Effective, String> {
    let (bundle, rules) = load(home, user_file, true, None)?;
    let selected = bundle
        .select
        .iter()
        .find(|entry| contains_path(cwd, &entry.path))
        .map(|entry| entry.profile.as_str())
        .or(bundle.profile.as_deref());
    let mut config = selected
        .and_then(|name| bundle.profiles.get(name))
        .unwrap_or(&bundle.base)
        .clone();
    config["profile"] = selected.map(Value::from).unwrap_or(Value::Null);
    Ok(Effective { config, rules })
}

fn contains_path(path: &Path, ancestor: &Path) -> bool {
    #[cfg(windows)]
    {
        let mut parts = path.components();
        ancestor.components().all(|part| {
            parts
                .next()
                .is_some_and(|other| part.as_os_str().eq_ignore_ascii_case(other.as_os_str()))
        })
    }
    #[cfg(not(windows))]
    {
        path.starts_with(ancestor)
    }
}

fn load(
    home: &Path,
    user_file: &Path,
    use_installed: bool,
    staged: Option<Option<&str>>,
) -> Result<(WorkerBundle, Vec<Rule>), String> {
    let installed = home.join(".agents/skills/orchestrate-harnesses");
    let modern = installed.join("config.yml");
    let legacy = installed.join("workers.yml");
    let embedded = || {
        worker_layer(
            DISTRIBUTED,
            Path::new(DISTRIBUTED_PATH),
            Syntax::LegacyWorker,
            Scope::Distributed,
        )
    };
    let (mut config, mut rules) = if use_installed {
        if let Some(source) = trusted_text(&modern, home, CONFIG_LIMIT)? {
            let loaded = worker_layer(&source, &modern, Syntax::Modern, Scope::Distributed)?;
            if let Some(source) = trusted_text(&legacy, home, CONFIG_LIMIT)? {
                warn_legacy(&legacy);
                let (old, _) =
                    worker_layer(&source, &legacy, Syntax::LegacyWorker, Scope::Distributed)?;
                if old != loaded.0 {
                    return Err(format!(
                        "{} and {}: conflicting distributed configuration layouts",
                        modern.display(),
                        legacy.display()
                    ));
                }
            }
            loaded
        } else if let Some(source) = trusted_text(&legacy, home, CONFIG_LIMIT)? {
            worker_layer(&source, &legacy, Syntax::LegacyWorker, Scope::Distributed)?
        } else {
            embedded()?
        }
    } else {
        embedded()?
    };

    let migrated = staged.is_some()
        || trusted_text(
            &workbench_state(home).join("config-v3-migrated"),
            home,
            CONFIG_LIMIT,
        )?
        .is_some();
    let source = match staged {
        Some(source) => source.map(str::to_owned),
        None => trusted_text(user_file, home, CONFIG_LIMIT)?,
    };
    let user = if let Some(source) = source {
        Some(worker_layer(
            &source,
            user_file,
            Syntax::Modern,
            Scope::User,
        )?)
    } else if !migrated {
        let real_home = env::home_dir().and_then(|path| absolute(&path).ok());
        let xdg = if real_home.as_deref() == Some(home) {
            env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
        } else {
            None
        };
        let legacy = xdg
            .unwrap_or_else(|| home.join(".config"))
            .join("agent-workbench/workers.yml");
        if let Some(source) = trusted_text(&legacy, home, CONFIG_LIMIT)? {
            warn_legacy(&legacy);
            Some(worker_layer(
                &source,
                &legacy,
                Syntax::LegacyWorker,
                Scope::User,
            )?)
        } else {
            None
        }
    } else {
        None
    };

    let mut user = user.unwrap_or_else(|| (Value::Mapping(Mapping::new()), Vec::new()));
    rules::compose_personal(&mut rules, user.1)?;
    let mut personal = user
        .0
        .get("personal_skill")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if personal.is_none() && !migrated {
        personal = operator_skill(home)?;
    }
    let mut personal_policy_paths = Vec::new();
    if let Some(name) = personal {
        let skill = home.join(".agents/skills").join(name);
        let modern = team_layout(&skill, "config", Syntax::Modern, home)?;
        let legacy = team_layout(&skill, "workers", Syntax::LegacyWorker, home)?;
        if let (Some(modern), Some(legacy)) = (&modern, &legacy) {
            if modern != legacy {
                return Err(format!(
                    "{}: conflicting team configuration layouts",
                    skill.display()
                ));
            }
        }
        let stem = if modern.is_some() {
            "config"
        } else {
            "workers"
        };
        personal_policy_paths.extend([
            skill.join(format!("{stem}.yml")),
            skill.join(format!("{stem}.d")),
            skill.join("automations.yml"),
            skill.join("automations.d"),
        ]);
        if let Some(team) = modern.or(legacy) {
            merge(&mut config, &team);
        }
    }
    let local = user
        .0
        .as_mapping_mut()
        .ok_or("user configuration must be a mapping")?;
    local.remove("personal_skill");
    local.remove("decide");
    merge(&mut config, &user.0);
    config["policy"]["rules"] = serde_yaml::to_value(rules::compiled_rules(&rules))
        .map_err(|_| "could not serialize configured rules")?;
    Ok((resolve_bundle(config, home, personal_policy_paths)?, rules))
}

fn warn_legacy(file: &Path) {
    eprintln!(
        "warning: reading legacy configuration at {}",
        file.display()
    );
}

fn compile_agent_policy(path: &Path, home: &Path) -> Result<Value, String> {
    let owned_from = if path.starts_with(home) {
        home
    } else {
        path.parent().unwrap_or(home)
    };
    inspect_parents(path, owned_from)?;
    let metadata = fs::symlink_metadata(path)
        .ok()
        .filter(|meta| meta.is_file() && owned(meta))
        .ok_or("policy.agent_policy must refer to a user-owned regular file without symlinks")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o022 != 0 {
            return Err("policy.agent_policy must not be writable by group or others".into());
        }
    }
    let (base, restrictions) = policy::load_layers(path, &[])?;
    if !fs::symlink_metadata(path).is_ok_and(|current| same_file(&metadata, &current)) {
        return Err("policy.agent_policy changed while loading".into());
    }
    let id = policy::builtins::Check::GithubPolling.rule().id;
    let setting = base.rules.get(id).map_or("warn", String::as_str).to_owned();
    let revision = policy::LayeredPolicy::new(base, restrictions)?.digest()?;
    let mut compiled = Mapping::new();
    compiled.insert(Value::from(id), Value::from(setting));
    compiled.insert(Value::from("revision"), Value::from(revision));
    Ok(Value::Mapping(compiled))
}

fn skill_name(value: &str) -> bool {
    value
        .bytes()
        .next()
        .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && value
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

fn operator_skill(home: &Path) -> Result<Option<String>, String> {
    let file = home.join(".config/agent-workbench/operator.json");
    let Some(source) = trusted_text(&file, home, CONFIG_LIMIT)? else {
        return Ok(None);
    };
    warn_legacy(&file);
    let data: serde_json::Value = serde_json::from_str(&source)
        .map_err(|_| format!("{}: cannot read operator.json as JSON", file.display()))?;
    operator_personal(&data, &file)
}

pub(crate) fn operator_personal(
    data: &serde_json::Value,
    file: &Path,
) -> Result<Option<String>, String> {
    let config = data.as_object().ok_or_else(|| {
        format!(
            "{}: operator.json must contain a JSON object",
            file.display()
        )
    })?;
    if config.contains_key("thermalHosts") {
        return Err(format!(
            "move thermalHosts from {} to policy.one_shot_thermal_hosts",
            file.display()
        ));
    }
    config
        .get("personalSkill")
        .map(|value| {
            value
                .as_str()
                .filter(|name| skill_name(name))
                .map(str::to_owned)
                .ok_or_else(|| {
                    format!(
                        "{}: operator.json personalSkill must be a lowercase skill name",
                        file.display()
                    )
                })
        })
        .transpose()
}

pub(crate) fn decision_endpoint(endpoint: &str) -> Result<String, String> {
    let url = url::Url::parse(endpoint).map_err(|_| "decide.endpoint must be an absolute URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "decide.endpoint must be an HTTP(S) URL without credentials, query, or fragment".into(),
        );
    }
    Ok(url.to_string())
}

pub(crate) fn migration_layer(source: &str, file: &Path, legacy: bool) -> Result<Mapping, String> {
    let syntax = if legacy {
        Syntax::LegacyWorker
    } else {
        Syntax::Modern
    };
    let (mut data, _) = worker_layer(source, file, syntax, Scope::User)?;
    if let Some(decide) = data.get_mut("decide") {
        if let Some(endpoint) = decide.get("endpoint").and_then(Value::as_str) {
            decide["endpoint"] = Value::from(decision_endpoint(endpoint)?);
        }
    }
    match data {
        Value::Mapping(data) => Ok(data),
        _ => unreachable!("validated settings are a mapping"),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Distributed,
    User,
    Team,
    Fragment,
}

fn worker_layer(
    source: &str,
    file: &Path,
    syntax: Syntax,
    scope: Scope,
) -> Result<(Value, Vec<Rule>), String> {
    let root = yaml::parse(source, file, syntax)?;
    let mut config = root.value(file)?;
    let version = if syntax == Syntax::Modern { 3 } else { 2 };
    if (scope == Scope::Distributed || config.get("version").is_some())
        && config["version"].as_i64() != Some(version)
    {
        return Err(format!("{}: version must be {version}", file.display()));
    }
    let valid = if scope == Scope::Fragment {
        check_keys(&config, &["version", "policy"], "fragment")
            .and_then(|_| check_keys(&config["policy"], FRAGMENT_KEYS, "fragment policy"))
    } else {
        let mut allowed = vec!["version"];
        allowed.extend(BASE_KEYS);
        allowed.extend(PROFILE_KEYS);
        if scope == Scope::User && syntax == Syntax::Modern {
            allowed.extend(["personal_skill", "decide"]);
        }
        check_keys(&config, &allowed, "workers")
    };
    valid.map_err(|error| format!("{}: {error}", file.display()))?;
    let rules = if matches!(scope, Scope::Distributed | Scope::User) {
        rules::source_rules(
            &root,
            file,
            if scope == Scope::Distributed {
                "distributed"
            } else {
                "personal"
            },
        )?
    } else {
        Vec::new()
    };
    let validate = || -> Result<(), String> {
        validate_shape(&config, matches!(scope, Scope::Distributed | Scope::User))?;
        if config["policy"].get("rule_mode").is_some()
            && !matches!(scope, Scope::User | Scope::Team)
        {
            return Err("policy.rule_mode belongs in the user or team base policy".into());
        }
        if let Some(path) = config["policy"].get("agent_policy") {
            if syntax != Syntax::Modern || !matches!(scope, Scope::User | Scope::Team) {
                return Err(
                    "policy.agent_policy belongs in the user or team base config.yml".into(),
                );
            }
            if text(path).is_none_or(|path| path.contains('\0') || !Path::new(path).is_absolute()) {
                return Err("policy.agent_policy must be an absolute path".into());
            }
        }
        validate_profile_shape(&config)?;
        if let Some(name) = config.get("personal_skill") {
            if name.as_str().is_none_or(|name| !skill_name(name)) {
                return Err("personal_skill must be a lowercase skill name".into());
            }
        }
        if let Some(decide) = config.get("decide") {
            check_keys(decide, &["endpoint", "model", "api_key_file"], "decide")
                .map_err(|_| "decide must be a mapping of endpoint, model, and api_key_file")?;
            for key in ["endpoint", "model", "api_key_file"] {
                if decide
                    .get(key)
                    .is_some_and(|value| text(value).is_none_or(|text| text.contains('\0')))
                {
                    return Err(format!("decide.{key} must be a nonblank string"));
                }
            }
            if let Some(endpoint) = decide.get("endpoint").and_then(Value::as_str) {
                decision_endpoint(endpoint)?;
            }
        }
        Ok(())
    };
    validate().map_err(|error| format!("{}: {error}", file.display()))?;
    config.as_mapping_mut().unwrap().remove("version");
    Ok((config, rules))
}

fn team_layout(
    skill: &Path,
    stem: &str,
    syntax: Syntax,
    home: &Path,
) -> Result<Option<Value>, String> {
    let file = skill.join(format!("{stem}.yml"));
    let directory = skill.join(format!("{stem}.d"));
    let mut base = match trusted_text(&file, home, CONFIG_LIMIT)? {
        Some(source) => {
            if syntax == Syntax::LegacyWorker {
                warn_legacy(&file);
            }
            Some(worker_layer(&source, &file, syntax, Scope::Team)?.0)
        }
        None => None,
    };
    inspect_parents(&directory, home)?;
    match fs::symlink_metadata(&directory) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(base),
        Ok(meta) if meta.is_dir() && owned(&meta) => {}
        _ => {
            return Err(format!(
                "{}: unsafe Worker fragment directory",
                directory.display()
            ))
        }
    }
    let entries = fs::read_dir(&directory)
        .map_err(|_| format!("{}: could not list fragments", directory.display()))?;
    let mut fragments = Vec::new();
    for entry in entries {
        let entry =
            entry.map_err(|_| format!("{}: could not read fragment entry", directory.display()))?;
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "yml")
            && !entry
                .file_type()
                .map_err(|_| "could not inspect fragment entry")?
                .is_dir()
        {
            fragments.push(path);
        }
    }
    if fragments.is_empty() {
        return Ok(base);
    }
    fragments.sort();
    let base = base.get_or_insert_with(|| Value::Mapping(Mapping::new()));
    let mut configs = Vec::new();
    for path in fragments {
        if syntax == Syntax::LegacyWorker {
            warn_legacy(&path);
        }
        let source = trusted_text(&path, home, CONFIG_LIMIT)?
            .ok_or_else(|| format!("{}: Worker fragment disappeared", path.display()))?;
        configs.push(worker_layer(&source, &path, syntax, Scope::Fragment)?.0);
    }

    for key in FRAGMENT_KEYS {
        let mut seen = BTreeSet::new();
        let mut list = Vec::new();
        let mut found = false;
        for policy in
            std::iter::once(&base["policy"]).chain(configs.iter().map(|config| &config["policy"]))
        {
            if let Some(entries) = policy.get(key).and_then(Value::as_sequence) {
                found = true;
                for entry in entries {
                    let identity = match *key {
                        "schedules" => (
                            entry["thread"].as_str().unwrap(),
                            entry["name"].as_str().unwrap(),
                        ),
                        "manager_model_pairs" => (
                            entry["thread"].as_str().unwrap(),
                            entry["model"].as_str().unwrap(),
                        ),
                        _ => ("", entry.as_str().unwrap()),
                    };
                    if !seen.insert(identity)
                        || entry
                            .get("task_id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| !seen.insert((id, "")))
                    {
                        return Err(format!(
                            "{}: duplicate policy.{key} entry",
                            directory.display()
                        ));
                    }
                    list.push(entry.clone());
                }
            }
        }
        if found {
            base["policy"][*key] = Value::Sequence(list);
        }
    }
    Ok(Some(base.clone()))
}

fn merge(base: &mut Value, overlay: &Value) {
    if let (Some(base), Some(overlay)) = (base.as_mapping_mut(), overlay.as_mapping()) {
        for (key, value) in overlay {
            if let Some(current) = base.get_mut(key) {
                if key.as_str() == Some("thread_limits")
                    && current.is_mapping()
                    && value.is_mapping()
                {
                    for (name, limit) in value.as_mapping().into_iter().flatten() {
                        let limit = current
                            .get(name)
                            .and_then(Value::as_i64)
                            .zip(limit.as_i64())
                            .map(|(old, new)| Value::from(old.min(new)))
                            .unwrap_or_else(|| limit.clone());
                        current[name.clone()] = limit;
                    }
                } else {
                    merge(current, value);
                }
            } else {
                base.insert(key.clone(), value.clone());
            }
        }
    } else {
        *base = overlay.clone();
    }
}

fn check_keys(value: &Value, allowed: &[&str], label: &str) -> Result<(), String> {
    let map = value
        .as_mapping()
        .ok_or_else(|| format!("{label} must be a mapping"))?;
    for key in map.keys() {
        if key.as_str().is_none_or(|name| !allowed.contains(&name)) {
            return Err(format!(
                "unknown key in {label}: {}",
                key.as_str().unwrap_or("<non-string>")
            ));
        }
    }
    Ok(())
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn safe_integer(value: &Value, min: i64) -> bool {
    value
        .as_i64()
        .is_some_and(|n| (min..=9_007_199_254_740_991).contains(&n))
}

fn positive_number(value: &Value) -> bool {
    value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0)
}

fn optional_field(
    value: &Value,
    key: &str,
    valid: impl FnOnce(&Value) -> bool,
    expected: &str,
) -> Result<(), String> {
    if value.get(key).is_some_and(|value| !valid(value)) {
        return Err(format!("{key} must be {expected}"));
    }
    Ok(())
}

fn string_list(value: &Value) -> bool {
    value
        .as_sequence()
        .is_some_and(|list| list.iter().all(|item| text(item).is_some()))
}

fn list<'a>(value: &'a Value, name: &str) -> Result<&'a [Value], String> {
    value
        .as_sequence()
        .map(Vec::as_slice)
        .ok_or_else(|| format!("{name} must be a list"))
}

fn address(value: &Value) -> Option<(&str, &str)> {
    if value.as_mapping()?.len() != 2 {
        return None;
    }
    let environment = value["environment"].as_str()?;
    let thread = value["thread"].as_str()?;
    valid_configured_address(environment, thread).then_some((environment, thread))
}

fn validate_shape(config: &Value, allow_rules: bool) -> Result<(), String> {
    if let Some(defaults) = config.get("defaults") {
        check_keys(defaults, &["effort", "timeout_s", "budget_usd"], "defaults")?;
        validate_defaults(defaults)?;
    }
    if let Some(tiers) = config.get("tiers") {
        for (key, tier) in tiers.as_mapping().ok_or("tiers must be a mapping")? {
            let name = key.as_str().ok_or("tier names must be strings")?;
            if !skill_name(name) || !name.starts_with(|c: char| c.is_ascii_lowercase()) {
                return Err(format!("invalid tier name: {name}"));
            }
            if tier.is_null() {
                continue;
            }
            check_keys(
                tier,
                &[
                    "harness",
                    "model",
                    "effort",
                    "timeout_s",
                    "budget_usd",
                    "claude_route",
                    "weekly_brake_percent",
                    "opt_in",
                    "provider",
                    "options",
                    "access",
                    "isolation",
                    "stamp",
                ],
                "tier",
            )?;
            validate_tier_fields(tier).map_err(|error| format!("tier {name}: {error}"))?;
        }
    }
    if let Some(ladder) = config.get("ladder") {
        for entry in list(ladder, "ladder")? {
            check_keys(
                entry,
                &["level", "tiers", "approval", "start_for"],
                "ladder entry",
            )?;
            optional_field(
                entry,
                "approval",
                |value| value.as_str() == Some("required"),
                "required or absent",
            )?;
            optional_field(
                entry,
                "start_for",
                string_list,
                "a list of task-kind strings",
            )?;
        }
    }
    if let Some(routing) = config.get("routing") {
        routing.as_mapping().ok_or("routing must be a mapping")?;
    }
    if let Some(policy) = config.get("policy") {
        validate_policy(policy, allow_rules)?;
    }
    Ok(())
}

fn validate_defaults(settings: &Value) -> Result<(), String> {
    optional_field(
        settings,
        "effort",
        |value| text(value).is_some(),
        "a nonempty string",
    )?;
    optional_field(
        settings,
        "timeout_s",
        |value| safe_integer(value, 1),
        "a positive integer",
    )?;
    optional_field(
        settings,
        "budget_usd",
        |value| value.is_null() || positive_number(value),
        "positive and finite or null",
    )
}

fn validate_tier_fields(tier: &Value) -> Result<(), String> {
    validate_defaults(tier)?;
    optional_field(
        tier,
        "harness",
        |value| matches!(value.as_str(), Some("codex" | "claude")),
        "codex or claude",
    )?;
    for field in ["model", "provider", "stamp"] {
        optional_field(
            tier,
            field,
            |value| text(value).is_some(),
            "a nonblank string",
        )?;
    }
    optional_field(tier, "opt_in", Value::is_bool, "a boolean")?;
    optional_field(
        tier,
        "options",
        |value| {
            value.as_mapping().is_some_and(|options| {
                options
                    .values()
                    .all(|value| value.is_string() || value.is_bool())
            })
        },
        "a mapping of strings or booleans",
    )?;
    optional_field(
        tier,
        "access",
        |value| matches!(value.as_str(), Some("write" | "read-only")),
        "write or read-only",
    )?;
    optional_field(
        tier,
        "isolation",
        |value| {
            value.as_sequence().is_some_and(|list| {
                !list.is_empty()
                    && list
                        .iter()
                        .all(|value| matches!(value.as_str(), Some("shared" | "worktree")))
            })
        },
        "a nonempty list of shared or worktree",
    )?;
    optional_field(
        tier,
        "claude_route",
        |value| value.is_null() || text(value).is_some(),
        "a nonempty string or null",
    )?;
    optional_field(
        tier,
        "weekly_brake_percent",
        |value| value.as_f64().is_some_and(|n| n > 0.0 && n <= 100.0),
        "greater than 0 and at most 100",
    )
}

fn validate_policy(policy: &Value, allow_rules: bool) -> Result<(), String> {
    check_keys(
        policy,
        &[
            "max_auto_rework",
            "thread_limits",
            "manager_turn_cap_mode",
            "context",
            "stop_classifier",
            "browser",
            "schedules",
            "manager_models",
            "manager_threads",
            "observer_threads",
            "manager_model_pairs",
            "one_shot_jobs",
            "one_shot_thermal_hosts",
            "chief_pm",
            "prompt_triage",
            "inbox_intake",
            "manager_result_checkpoint",
            "rules",
            "agent_policy",
            "rule_mode",
        ],
        "policy",
    )?;
    if !allow_rules && policy.get("rules").is_some() {
        return Err("policy.rules is allowed only in the shipped and user layers".into());
    }
    optional_field(
        policy,
        "rule_mode",
        |value| matches!(value.as_str(), Some("enforce" | "preview")),
        "enforce or preview",
    )?;
    optional_field(
        policy,
        "max_auto_rework",
        |value| safe_integer(value, 0),
        "a nonnegative integer",
    )?;
    optional_field(policy, "prompt_triage", Value::is_bool, "a boolean")?;
    optional_field(
        policy,
        "manager_turn_cap_mode",
        |value| matches!(value.as_str(), Some("block" | "advisory")),
        "block or advisory",
    )?;
    optional_field(
        policy,
        "manager_result_checkpoint",
        |value| value.as_bool() == Some(false) || value.as_str() == Some("ostrom"),
        "false or ostrom",
    )?;
    optional_field(
        policy,
        "chief_pm",
        |value| address(value).is_some(),
        "an exact environment and thread address",
    )?;
    if let Some(intake) = policy
        .get("inbox_intake")
        .filter(|value| value.as_bool() != Some(false))
    {
        check_keys(intake, &["coordinator"], "policy.inbox_intake")?;
        if address(&intake["coordinator"]).is_none() {
            return Err(
                "policy.inbox_intake.coordinator must be an exact environment and thread address"
                    .into(),
            );
        }
    }
    for key in ["manager_models", "manager_threads", "observer_threads"] {
        optional_field(policy, key, string_list, "a list of nonblank strings")?;
    }
    if let Some(pairs) = policy.get("manager_model_pairs") {
        for pair in list(pairs, "policy.manager_model_pairs")? {
            check_keys(
                pair,
                &["thread", "model"],
                "policy.manager_model_pairs entry",
            )?;
            if ["thread", "model"]
                .iter()
                .any(|key| text(&pair[*key]).is_none_or(|value| value != value.trim()))
            {
                return Err("policy.manager_model_pairs requires nonblank thread and model IDs without surrounding whitespace".into());
            }
        }
    }
    if let Some(limits) = policy.get("thread_limits") {
        let names = THREAD_LIMITS.map(|(name, _)| name);
        check_keys(limits, &names, "policy.thread_limits")?;
        for name in names {
            optional_field(
                limits,
                name,
                |value| safe_integer(value, 1),
                "a positive integer",
            )
            .map_err(|error| format!("policy.thread_limits.{error}"))?;
        }
    }
    if let Some(context) = policy.get("context") {
        let mut keys = CONTEXT_INTEGERS.to_vec();
        keys.push("manager_models");
        check_keys(context, &keys, "policy.context")?;
        for key in CONTEXT_INTEGERS {
            let min = if *key == "worker_window" { 100_000 } else { 1 };
            optional_field(
                context,
                key,
                |value| (*key != "max_tokens" && value.is_null()) || safe_integer(value, min),
                "a valid context window",
            )?;
        }
        optional_field(
            context,
            "manager_models",
            string_list,
            "a list of model strings",
        )?;
    }
    if let Some(classifier) = policy
        .get("stop_classifier")
        .filter(|value| !value.is_null())
    {
        check_keys(classifier, &["url", "model"], "policy.stop_classifier")?;
        if text(&classifier["model"]).is_none()
            || classifier["url"]
                .as_str()
                .and_then(|url| url::Url::parse(url).ok())
                .is_none_or(|url| !matches!(url.scheme(), "http" | "https"))
        {
            return Err("policy.stop_classifier requires a model and an HTTP(S) URL".into());
        }
    }
    if let Some(browser) = policy.get("browser") {
        check_keys(browser, &["profiles"], "policy.browser")?;
        if let Some(profiles) = browser.get("profiles") {
            for (id, profile) in profiles
                .as_mapping()
                .ok_or("policy.browser.profiles must be a mapping")?
            {
                if text(id).is_none_or(|id| {
                    id.contains(char::is_whitespace)
                        || matches!(id, "default" | "incognito" | "__proto__")
                }) {
                    return Err("invalid bot profile ID".into());
                }
                check_keys(profile, &["urls"], "policy.browser.profiles entry")?;
                if list(&profile["urls"], "policy.browser profile URLs")?
                    .iter()
                    .any(|url| {
                        url.as_str().is_none_or(|url| {
                            !url.get(..8)
                                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
                                || url.contains(['\\', ' ', '\t', '\r', '\n'])
                                || url::Url::parse(url).ok().is_none_or(|url| {
                                    url.scheme() != "https"
                                        || !url.username().is_empty()
                                        || url.password().is_some()
                                })
                        })
                    })
                {
                    return Err("policy.browser profile URLs must be absolute HTTPS URLs without credentials".into());
                }
            }
        }
    }
    if let Some(schedules) = policy.get("schedules") {
        for schedule in list(schedules, "policy.schedules")? {
            validate_schedule(schedule)?;
        }
    }
    if let Some(hosts) = policy.get("one_shot_thermal_hosts") {
        if list(hosts, "policy.one_shot_thermal_hosts")?
            .iter()
            .any(|host| !short_host(host))
        {
            return Err("policy.one_shot_thermal_hosts must be a list of short hostnames".into());
        }
    }
    if let Some(jobs) = policy.get("one_shot_jobs") {
        let mut seen = BTreeSet::new();
        for job in list(jobs, "policy.one_shot_jobs")? {
            validate_job(job)?;
            if !seen.insert(job["id"].as_str().unwrap()) {
                return Err("policy.one_shot_jobs repeats a job ID".into());
            }
        }
    }
    Ok(())
}

fn short_host(value: &Value) -> bool {
    value.as_str().is_some_and(valid_one_shot_host)
}

fn validate_job(job: &Value) -> Result<(), String> {
    check_keys(
        job,
        &[
            "id",
            "host",
            "parent_thread",
            "argv",
            "cwd",
            "cpu_quota_percent",
            "timeout_s",
            "expires_at",
        ],
        "one-shot job",
    )?;
    let path = |value: &Value| {
        value
            .as_str()
            .is_some_and(|path| !path.contains('\0') && Path::new(path).is_absolute())
    };
    let argv = list(&job["argv"], "one-shot job argv")?;
    let expiry = job["expires_at"].as_str().unwrap_or_default();
    if !job["id"].as_str().is_some_and(valid_one_shot_id)
        || !short_host(&job["host"])
        || text(&job["parent_thread"]).is_none_or(|thread| thread.contains(char::is_whitespace))
        || !path(&job["cwd"])
        || argv.first().is_none_or(|value| !path(value))
        || argv
            .iter()
            .any(|arg| arg.as_str().is_none_or(|arg| arg.contains('\0')))
        || !safe_integer(&job["cpu_quota_percent"], 1)
        || job["cpu_quota_percent"].as_i64().unwrap_or_default() > 100
        || !safe_integer(&job["timeout_s"], 1)
        || expiry.len() != 20
        || !expiry.ends_with('Z')
        || OffsetDateTime::parse(expiry, &Rfc3339).is_err()
    {
        return Err(
            "policy.one_shot_jobs entry does not describe a valid registered one-shot job".into(),
        );
    }
    Ok(())
}

fn validate_schedule(entry: &Value) -> Result<(), String> {
    check_keys(
        entry,
        &[
            "name",
            "thread",
            "schedule",
            "task_id",
            "fresh_session",
            "allow_interval_enable",
        ],
        "schedule preference",
    )?;
    if text(&entry["name"]).is_none() || text(&entry["thread"]).is_none() {
        return Err("policy.schedules entries require nonblank name and thread strings".into());
    }
    optional_field(
        entry,
        "task_id",
        |value| text(value).is_some(),
        "a nonblank string",
    )?;
    optional_field(entry, "fresh_session", Value::is_bool, "a boolean")?;
    let schedule = &entry["schedule"];
    optional_field(
        entry,
        "allow_interval_enable",
        |value| {
            value.is_bool()
                && schedule["type"].as_str() == Some("interval")
                && entry.get("task_id").is_some()
        },
        "a boolean on an existing interval with a task_id",
    )?;
    match schedule["type"].as_str() {
        Some("interval") => {
            check_keys(schedule, &["type", "everyMs"], "interval schedule")?;
            if !safe_integer(&schedule["everyMs"], 60_000) {
                return Err("schedule.everyMs must be a safe integer of at least 60000".into());
            }
        }
        Some("fixed_time") => {
            check_keys(
                schedule,
                &["type", "timeOfDay", "weekdays"],
                "fixed-time schedule",
            )?;
            let clock = schedule["timeOfDay"]
                .as_str()
                .unwrap_or_default()
                .as_bytes();
            if !matches!(
                clock,
                [b'0'..=b'1', b'0'..=b'9', b':', b'0'..=b'5', b'0'..=b'9']
                    | [b'2', b'0'..=b'3', b':', b'0'..=b'5', b'0'..=b'9']
            ) {
                return Err("schedule.timeOfDay must be a 24-hour HH:MM string".into());
            }
            optional_field(
                schedule,
                "weekdays",
                |days| {
                    days.as_sequence().is_some_and(|days| {
                        days.iter()
                            .all(|day| day.as_i64().is_some_and(|day| (0..=6).contains(&day)))
                    })
                },
                "a list of integers from 0 to 6",
            )?;
        }
        Some("once") => {
            check_keys(schedule, &["type", "runAt"], "one-time schedule")?;
            if schedule["runAt"]
                .as_str()
                .is_none_or(|stamp| OffsetDateTime::parse(stamp, &Rfc3339).is_err())
            {
                return Err("schedule.runAt must be an ISO 8601 timestamp with a timezone".into());
            }
        }
        _ => return Err("schedule.type must be interval, fixed_time, or once".into()),
    }
    Ok(())
}

fn validate_profile_shape(config: &Value) -> Result<(), String> {
    if let Some(profiles) = config.get("profiles") {
        for (name, profile) in profiles.as_mapping().ok_or("profiles must be a mapping")? {
            if text(name).is_none() {
                return Err("profile name must be nonempty".into());
            }
            check_keys(profile, BASE_KEYS, "profile")?;
            validate_shape(profile, false)?;
            for key in [
                "chief_pm",
                "inbox_intake",
                "prompt_triage",
                "manager_result_checkpoint",
                "one_shot_jobs",
                "one_shot_thermal_hosts",
                "agent_policy",
                "rule_mode",
            ] {
                if profile["policy"].get(key).is_some() {
                    return Err(format!("policy.{key} belongs in the base policy"));
                }
            }
            if ["chief", "failover"].iter().any(|key| {
                profile["routing"]
                    .get(*key)
                    .is_some_and(|value| !value.is_sequence())
            }) {
                return Err("Chief routing belongs in base routing".into());
            }
        }
    }
    optional_field(
        config,
        "profile",
        |value| value.is_null() || text(value).is_some(),
        "null or a nonblank profile name",
    )?;
    if let Some(select) = config.get("select") {
        for entry in list(select, "select")? {
            check_keys(entry, &["path", "profile"], "select entry")?;
            if text(&entry["path"]).is_none() || text(&entry["profile"]).is_none() {
                return Err("select.path and select.profile must be nonblank strings".into());
            }
        }
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkerBundle {
    base: Value,
    profiles: Mapping,
    profile: Option<String>,
    select: Vec<Selection>,
    personal_policy_paths: Vec<PathBuf>,
}

#[derive(Serialize)]
struct Selection {
    path: PathBuf,
    profile: String,
}

fn resolve_bundle(
    config: Value,
    home: &Path,
    personal_policy_paths: Vec<PathBuf>,
) -> Result<WorkerBundle, String> {
    let mut base = Value::Mapping(Mapping::new());
    for key in BASE_KEYS {
        if let Some(value) = config.get(key) {
            base[*key] = value.clone();
        }
    }
    let agent_policy = base
        .get_mut("policy")
        .and_then(Value::as_mapping_mut)
        .and_then(|policy| policy.remove("agent_policy"));
    let mut profiles = Mapping::new();
    if let Some(overlays) = config["profiles"].as_mapping() {
        for (name, overlay) in overlays {
            let mut profile = base.clone();
            merge(&mut profile, overlay);
            resolve(&mut profile).map_err(|error| {
                format!("profile {}: {error}", name.as_str().unwrap_or_default())
            })?;
            profiles.insert(name.clone(), profile);
        }
    }
    resolve(&mut base)?;
    if let Some(path) = agent_policy.as_ref().and_then(Value::as_str) {
        base["policy"]["agent_policy"] = compile_agent_policy(Path::new(path), home)?;
    }

    let selected = config["profile"].as_str();
    let mut select = Vec::new();
    if selected.is_some_and(|name| !profiles.contains_key(name)) {
        return Err(format!("undefined default profile: {}", selected.unwrap()));
    }
    if let Some(entries) = config["select"].as_sequence() {
        for entry in entries {
            let name = entry["profile"].as_str().unwrap();
            if !profiles.contains_key(name) {
                return Err(format!("select references undefined profile: {name}"));
            }
            let path = entry["path"].as_str().unwrap();
            let expanded = if path == "~" {
                home.to_path_buf()
            } else if let Some(rest) = path.strip_prefix("~/").or_else(|| {
                if cfg!(windows) {
                    path.strip_prefix("~\\")
                } else {
                    None
                }
            }) {
                home.join(rest)
            } else {
                PathBuf::from(path)
            };
            select.push(Selection {
                path: absolute(&expanded)?,
                profile: name.into(),
            });
        }
    }
    Ok(WorkerBundle {
        base,
        profiles,
        profile: selected.map(str::to_owned),
        select,
        personal_policy_paths,
    })
}

fn resolve(config: &mut Value) -> Result<(), String> {
    let defaults = config["defaults"].clone();
    if text(&defaults["effort"]).is_none() || !safe_integer(&defaults["timeout_s"], 1) {
        return Err("defaults require effort and a positive timeout_s".into());
    }
    let tiers = config["tiers"]
        .as_mapping_mut()
        .ok_or("tiers must be a mapping")?;
    tiers.retain(|_, tier| !tier.is_null());
    for (name, tier) in tiers.iter_mut() {
        let name = name.as_str().unwrap_or_default();
        let mut resolved = defaults.clone();
        resolved["opt_in"] = Value::Bool(false);
        merge(&mut resolved, tier);
        let harness = resolved["harness"].as_str();
        if text(&resolved["model"]).is_none()
            || (harness.is_none() && resolved.get("provider").is_none())
        {
            return Err(format!(
                "tier {name} needs a model and, unless provider is set, a harness"
            ));
        }
        if !resolved["budget_usd"].is_null() && harness != Some("claude") {
            return Err(format!("tier {name}: budget_usd is Claude only"));
        }
        if resolved.get("claude_route").is_some() && harness != Some("codex") {
            return Err(format!("tier {name}: claude_route is Codex only"));
        }
        if resolved["access"].as_str() == Some("read-only")
            && resolved["isolation"].as_sequence().is_some_and(|values| {
                values
                    .iter()
                    .any(|value| value.as_str() == Some("worktree"))
            })
        {
            return Err(format!(
                "tier {name}: read-only tiers cannot list worktree in isolation"
            ));
        }
        *tier = resolved;
    }
    let tiers = config["tiers"]
        .as_mapping()
        .ok_or("tiers must be a mapping")?;
    let ladder = list(&config["ladder"], "ladder")?;
    if ladder.is_empty() {
        return Err("ladder must be a nonempty list".into());
    }
    let mut levels = BTreeSet::new();
    let mut used_tiers = BTreeSet::new();
    for level in ladder {
        let name = text(&level["level"])
            .filter(|name| levels.insert(*name))
            .ok_or("ladder level must be a unique nonempty string")?;
        let names = list(&level["tiers"], "ladder tiers")?;
        if names.is_empty() {
            return Err(format!("level {name}: tiers must be a nonempty list"));
        }
        for tier in names {
            let tier = tier.as_str().ok_or("ladder tier names must be strings")?;
            let config = tiers
                .get(tier)
                .ok_or_else(|| format!("level {name}: undefined tier {tier}"))?;
            if !used_tiers.insert(tier) {
                return Err(format!("tier {tier} occurs in multiple ladder entries"));
            }
            if config["opt_in"].as_bool() == Some(true) {
                return Err(format!("opt_in tier {tier} cannot appear in the ladder"));
            }
        }
    }
    let policy = &config["policy"];
    if !safe_integer(&policy["max_auto_rework"], 0)
        || !safe_integer(&policy["context"]["max_tokens"], 1)
    {
        return Err(
            "policy requires a nonnegative max_auto_rework and a positive context.max_tokens"
                .into(),
        );
    }
    let chief = address(&policy["chief_pm"]);
    if let Some(coordinator) = address(&policy["inbox_intake"]["coordinator"]) {
        if chief.is_none() || chief == Some(coordinator) {
            return Err("policy.inbox_intake requires a policy.chief_pm address distinct from its Coordinator".into());
        }
    }
    if let Some(routing) = config["routing"].as_mapping() {
        validate_routing(routing, tiers, chief.is_some())?;
    }
    if policy.get("observer_threads").is_none() {
        config["policy"]["observer_threads"] = Value::Sequence(Vec::new());
    }
    if config["policy"]["context"].get("manager_models").is_none() {
        config["policy"]["context"]["manager_models"] =
            Value::Sequence(vec![Value::from("claude-opus-5-5")]);
    }
    Ok(())
}

fn validate_routing(routing: &Mapping, tiers: &Mapping, has_chief: bool) -> Result<(), String> {
    let chief = routing.get("chief").filter(|value| !value.is_sequence());
    let failover = routing.get("failover").filter(|value| !value.is_sequence());
    if let Some(chief) = chief {
        check_keys(chief, &["allowed_senders"], "routing.chief")?;
        let mut seen = BTreeSet::new();
        let allowed = list(&chief["allowed_senders"], "routing.chief.allowed_senders")?;
        if allowed.len() > 32
            || allowed.iter().any(|value| {
                address(value).is_none_or(|(env, thread)| {
                    !valid_chief_route_id(env)
                        || !valid_chief_route_id(thread)
                        || !seen.insert((env, thread))
                })
            })
        {
            return Err("routing.chief.allowed_senders must list at most 32 distinct exact environment and thread pairs".into());
        }
        if !has_chief {
            return Err("routing.chief requires policy.chief_pm".into());
        }
    }
    if let Some(failover) = failover {
        check_keys(failover, &["audit"], "routing.failover")?;
        if chief.is_none() || !failover["audit"].is_bool() {
            return Err("routing.failover requires routing.chief and a boolean audit flag".into());
        }
    }
    for (kind, names) in routing {
        if matches!(kind.as_str(), Some("chief" | "failover")) && !names.is_sequence() {
            continue;
        }
        if list(names, "routing")?
            .iter()
            .any(|name| !name.is_string() || !tiers.contains_key(name))
        {
            return Err("routing must list configured tier names".into());
        }
    }
    Ok(())
}
