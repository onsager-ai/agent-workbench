use serde_json::{json, Map, Value};

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

const READ_ONLY_STAMP: &str = "This Worker is read-only: no file writes or edits (including write_file and edit_file), commits, pushes, PRs, or other state changes. Do not use heredocs, python3 or node scripts, git fetch, or shell redirections. Use native read tools or simple read-only commands. Return drafted text or reports in your reply without writing them to disk.";

pub fn prepare_dispatch(
    harness: &str,
    route: &str,
    input: &Value,
    config: &Value,
) -> Option<Value> {
    let mut updated = input.as_object()?.clone();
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
                                    == Some(provider.as_deref().unwrap_or(harness))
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
                || provider.is_none() && harness == "codex"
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
        if harness == "antigravity" || !stamps.is_empty() {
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
    (&updated != input).then_some(updated)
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

fn rows(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn exact_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    field(value, key).filter(|value| !value.trim().is_empty())
}

const EXPANDED: [&str; 3] = ["full-access", "auto-accept-edits", "auto"];
pub fn expanded_runtime(mode: &Value) -> bool {
    mode.as_str().is_some_and(|mode| EXPANDED.contains(&mode))
}

pub fn normalized_model(model: &str) -> &str {
    let model = model.strip_suffix("[1m]").unwrap_or(model);
    let model = model.rsplit('/').next().unwrap_or(model);
    model.strip_prefix("auto-").unwrap_or(model)
}

pub fn requires_l3_approval(config: &Value, model: Option<&str>, names: &[Option<&str>]) -> bool {
    let model = model.map(normalized_model);
    if model.is_some_and(|name| {
        let lower = name.to_ascii_lowercase();
        let family = lower.strip_prefix("claude-").unwrap_or(&lower);
        family == "opus" || family.starts_with("opus-")
    }) {
        return true;
    }
    rows(&config["ladder"]).any(|row| {
        (row["level"] == "L3" || row["approval"] == "required")
            && rows(&row["tiers"]).any(|name| {
                let Some(name) = name.as_str() else {
                    return false;
                };
                let tier = &config["tiers"][name];
                names.contains(&Some(name)) || matches_normalized_tier(name, tier, model)
            })
    })
}

pub fn matches_normalized_tier(name: &str, tier: &Value, model: Option<&str>) -> bool {
    [
        Some(name),
        exact_field(tier, "model"),
        field(tier, "claude_route")
            .map(str::trim)
            .filter(|value| !value.is_empty()),
    ]
    .into_iter()
    .flatten()
    .any(|candidate| Some(normalized_model(candidate)) == model)
}

pub fn exact_manager_model(
    policy: &Value,
    thread: &str,
    model: &str,
    provider: Option<&str>,
) -> bool {
    rows(&policy["manager_model_pairs"])
        .any(|pair| pair["thread"] == thread && pair["model"] == model)
        || (rows(&policy["manager_threads"]).any(|value| value == thread)
            && rows(&policy["manager_models"])
                .filter_map(Value::as_str)
                .any(|value| {
                    value == model
                        || (provider == Some("codex")
                            && value.strip_prefix("codex/").unwrap_or(value)
                                == model.strip_prefix("codex/").unwrap_or(model))
                }))
}

pub fn inherits_model(model: Option<&str>) -> bool {
    model.is_none_or(|model| {
        matches!(
            model.trim_end_matches("[1m]").to_ascii_lowercase().as_str(),
            "default" | "inherit" | "auto"
        )
    })
}

pub fn stamp_worker_role(route: &str, manager: bool, input: &Value) -> Option<Value> {
    if !manager || route != "delegate_task" || !input.is_object() {
        return None;
    }
    let task = field(input, "task").unwrap_or_default();
    if task.lines().any(|line| line == "Role: Worker") {
        return None;
    }
    let mut updated = input.clone();
    updated["task"] = json!(format!("Role: Worker\n{task}"));
    Some(updated)
}
