use super::{
    advice, approval_reference, block, exact_field, field, has, nonblank, record_approval, Context,
    Findings, READ_ONLY,
};
use serde_json::Value;
use std::{env, path::Path};

const CONFIG: &str = "The installed Worker configuration is missing or invalid.";
const L3: &str =
    "This model needs the user's approval. Add a valid L3 approval reference to the brief.";
const EXPANDED: [&str; 3] = ["full-access", "auto-accept-edits", "auto"];
pub(super) const EFFORTS: [&str; 7] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

fn expanded(mode: &Value) -> bool {
    mode.as_str().is_some_and(|mode| EXPANDED.contains(&mode))
}

fn normalized(model: &str) -> &str {
    let model = model.strip_suffix("[1m]").unwrap_or(model);
    let model = model.rsplit('/').next().unwrap_or(model);
    model.strip_prefix("auto-").unwrap_or(model)
}

fn provider_model(model: &str) -> &str {
    model
        .rsplit_once('[')
        .filter(|(_, marker)| marker.ends_with(']'))
        .map_or(model, |(model, _)| model)
}

#[derive(Default)]
pub(super) struct Match<'a> {
    pub tier: Option<(&'a str, &'a Value)>,
    mismatch: bool,
}

pub(super) fn match_tier<'a>(
    config: &'a Value,
    model: Option<&str>,
    provider: Option<&str>,
    driver: Option<&str>,
) -> Match<'a> {
    let Some(tiers) = config["tiers"].as_object() else {
        return Match::default();
    };
    let matches_provider = |key| {
        tiers
            .values()
            .any(|tier| exact_field(tier, "provider") == Some(key))
    };
    if provider.is_some_and(matches_provider) {
        let tier = tiers
            .iter()
            .find(|(_, tier)| {
                exact_field(tier, "provider") == provider
                    && model.is_some()
                    && exact_field(tier, "model") == model
            })
            .map(|(name, tier)| (name.as_str(), tier));
        return Match {
            mismatch: tier.is_none(),
            tier,
        };
    }
    if driver.is_some_and(matches_provider)
        || (provider.is_none()
            && model.is_some()
            && tiers.values().any(|tier| {
                exact_field(tier, "provider").is_some() && exact_field(tier, "model") == model
            }))
    {
        return Match {
            tier: None,
            mismatch: true,
        };
    }
    let tier = model.map(provider_model).and_then(|full| {
        let short = full.rsplit('/').next().unwrap_or(full);
        tiers
            .iter()
            .find(|(name, tier)| {
                exact_field(tier, "provider").is_none()
                    && (name.as_str() == full
                        || [exact_field(tier, "model"), field(tier, "claude_route")]
                            .into_iter()
                            .flatten()
                            .any(|value| value == full || value == short))
            })
            .map(|(name, tier)| (name.as_str(), tier))
    });
    Match {
        tier,
        mismatch: false,
    }
}

fn gated(config: &Value, model: Option<&str>, names: &[Option<&str>]) -> bool {
    let model = model.map(normalized);
    if model.is_some_and(|name| {
        let lower = name.to_ascii_lowercase();
        let family = lower.strip_prefix("claude-").unwrap_or(&lower);
        family == "opus" || family.starts_with("opus-")
    }) {
        return true;
    }
    super::rows(&config["ladder"]).any(|row| {
        (row["level"] == "L3" || row["approval"] == "required")
            && super::rows(&row["tiers"]).any(|name| {
                let Some(name) = name.as_str() else {
                    return false;
                };
                let tier = &config["tiers"][name];
                names.contains(&Some(name)) || normalized_tier(name, tier, model)
            })
    })
}

fn normalized_tier(name: &str, tier: &Value, model: Option<&str>) -> bool {
    [
        Some(name),
        exact_field(tier, "model"),
        field(tier, "claude_route"),
    ]
    .into_iter()
    .flatten()
    .any(|candidate| Some(normalized(candidate)) == model)
}

fn approve_l3(
    required: bool,
    brief: Option<&str>,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) -> bool {
    if !required {
        return true;
    }
    if let Some(reference) = approval_reference(brief, "L3 approval: ") {
        record_approval(approvals, "l3-approval", Some(reference));
        true
    } else {
        block(findings, "l3-approval", L3);
        false
    }
}

pub(super) fn exact_manager_model(
    policy: &Value,
    thread: &str,
    model: &str,
    provider: Option<&str>,
) -> bool {
    super::rows(&policy["manager_model_pairs"])
        .any(|pair| pair["thread"] == thread && pair["model"] == model)
        || (super::contains(&policy["manager_threads"], thread)
            && super::rows(&policy["manager_models"])
                .filter_map(Value::as_str)
                .any(|value| {
                    value == model
                        || (provider == Some("codex")
                            && value.strip_prefix("codex/").unwrap_or(value)
                                == model.strip_prefix("codex/").unwrap_or(model))
                }))
}

fn config_ok(ctx: &Context<'_>, protected: bool, findings: &mut Findings) -> bool {
    policy_available(
        ctx.profiles.is_some(),
        ctx.profiles_error,
        protected,
        findings,
    )
}

fn policy_available(
    present: bool,
    invalid: bool,
    protected: bool,
    findings: &mut Findings,
) -> bool {
    if invalid {
        findings.push((
            "policy-error",
            "error",
            "The installed Worker policy could not be evaluated.".into(),
        ));
    }
    if invalid || (!present && protected) {
        block(findings, "worker-config", CONFIG);
        false
    } else {
        if !present {
            advice(findings, "worker-config-unavailable", CONFIG);
        }
        true
    }
}

fn native_definition(ctx: &Context<'_>, name: &str, expected: &str) -> bool {
    if !name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return false;
    }
    let agent_file = format!("agents/{name}.md");
    let local = ctx
        .event
        .get("cwd")
        .and_then(Value::as_str)
        .map(Path::new)
        .filter(|cwd| cwd.is_absolute())
        .map(super::state::canonical_prefix)
        .and_then(|cwd| {
            cwd.ancestors()
                .filter(|path| *path != ctx.paths.home.as_path())
                .map(|path| path.join(".claude").join(&agent_file))
                .find(|path| std::fs::symlink_metadata(path).is_ok())
        });
    let path = local.unwrap_or_else(|| {
        env::var_os("CLAUDE_CONFIG_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| ctx.paths.home.join(".claude"))
            .join(agent_file)
    });
    let Ok(bytes) = super::state::read(&path, 64 * 1024) else {
        return false;
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return false;
    };
    let mut lines = text.lines();
    if lines.next() != Some("---") {
        return false;
    }
    let mut model = None;
    for line in lines {
        if line == "---" {
            return model == Some(expected);
        }
        if let Some(value) = line.strip_prefix("model:").map(str::trim) {
            let value = value
                .strip_prefix('"')
                .and_then(|value| value.strip_suffix('"'))
                .or_else(|| {
                    value
                        .strip_prefix('\'')
                        .and_then(|value| value.strip_suffix('\''))
                })
                .unwrap_or(value);
            if model.replace(value).is_some() {
                return false;
            }
        }
    }
    false
}

fn effort(tier: &Value, requested: Option<&str>, findings: &mut Findings) {
    if tier["harness"] == "codex" {
        if let Some(preferred) = field(tier, "effort").filter(|effort| EFFORTS.contains(effort)) {
            if requested.is_some_and(|requested| requested != preferred) {
                advice(findings, "worker-effort", "");
            }
        }
    }
}

fn inherited(model: Option<&str>) -> bool {
    model.is_none_or(|model| {
        matches!(
            model.trim_end_matches("[1m]").to_ascii_lowercase().as_str(),
            "default" | "inherit" | "auto"
        )
    })
}

pub(super) fn codex_shell(
    ctx: &Context<'_>,
    call: &super::codex::Invocation,
    cwd: &Path,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) {
    let profile = ctx
        .profiles
        .as_ref()
        .map(|profiles| profiles.for_directory(cwd))
        .transpose();
    if ctx.profiles_error || profile.is_err() {
        policy_available(false, true, false, findings);
        return;
    }
    let config = profile
        .as_ref()
        .ok()
        .and_then(|profile| *profile)
        .unwrap_or(&Value::Null);
    let model = call
        .model
        .as_deref()
        .filter(|model| nonblank(model).is_some());
    let model = if inherited(model) {
        advice(findings, "inherited-model", "");
        ctx.event.get("model").and_then(Value::as_str)
    } else {
        model
    };
    let selected = config["tiers"].as_object().and_then(|tiers| {
        tiers.iter().find(|(name, tier)| {
            tier["provider"].is_null() && normalized_tier(name, tier, model.map(normalized))
        })
    });
    if gated(config, model, &[selected.map(|(name, _)| name.as_str())]) {
        let brief = call.brief.as_deref().unwrap_or_default();
        // v0.4 recognizes the approval marker separately from audit normalization.
        if brief.lines().any(|line| {
            line.strip_prefix("L3 approval: ")
                .is_some_and(|value| value.starts_with(|ch: char| !ch.is_whitespace()))
        }) {
            record_approval(
                approvals,
                "l3-approval",
                approval_reference(Some(brief), "L3 approval: "),
            );
        } else {
            block(findings, "l3-approval", L3);
            return;
        }
    }
    let read_only = call.sandbox.as_deref() == Some("read-only");
    if !policy_available(!config.is_null(), false, read_only, findings) {
        return;
    }
    if let Some((_, tier)) = selected {
        if tier["access"] == "read-only" && !read_only {
            block(
                findings,
                "reviewer-isolation",
                "Read-only Workers require the read-only sandbox.",
            );
            return;
        }
        effort(tier, call.effort.as_deref(), findings);
    } else if !config.is_null() {
        advice(findings, "delegation-tier", "");
    }
}

pub(super) fn t3_delegate(
    ctx: &Context<'_>,
    input: &Value,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) {
    if ctx.read_only() {
        findings.push(READ_ONLY);
        return;
    }
    let target = &input["target"];
    let provider = exact_field(target, "providerInstanceId");
    let driver = exact_field(target, "driverKind");
    let config = ctx.config();
    let preferred = super::rows(&config["ladder"])
        .filter(|row| row["approval"] != "required" && row["level"] != "L3")
        .flat_map(|row| super::rows(&row["tiers"]))
        .filter_map(Value::as_str)
        .map(|name| &config["tiers"][name])
        .find(|tier| {
            tier["opt_in"] != true
                && tier["access"] != "read-only"
                && if let Some(tier_provider) = exact_field(tier, "provider") {
                    Some(tier_provider) == provider.or(driver)
                } else {
                    field(tier, "harness") == Some(provider.or(driver).unwrap_or(ctx.harness))
                }
        });
    let explicit_model = exact_field(target, "model");
    let model = explicit_model.or_else(|| preferred.and_then(|tier| exact_field(tier, "model")));
    let matched = match_tier(config, model, provider, driver);
    let (name, tier) = matched
        .tier
        .map_or((None, &Value::Null), |(name, tier)| (Some(name), tier));
    let readonly = tier["access"] == "read-only";
    let protected = readonly || expanded(&input["runtimeMode"]);
    if !config_ok(ctx, protected, findings) {
        return;
    }
    if explicit_model.is_none() {
        advice(
            findings,
            "delegation-model",
            "Set target.model to the configured Worker model.",
        );
        // The native evaluator cannot fill the dispatch target. Never accept an
        // inherited, unobservable model in place of the reviewed tier.
        block(
            findings,
            "worker-config",
            "Select the Worker model explicitly.",
        );
        return;
    }
    if inherited(model) {
        advice(findings, "inherited-model", "");
        block(
            findings,
            "worker-config",
            "Select the Worker model explicitly.",
        );
        return;
    }
    if matched.mismatch || (ctx.profiles.is_some() && name.is_none()) {
        advice(findings, "delegation-tier", "");
        if protected {
            block(
                findings,
                "worker-config",
                "Could not verify the Worker tier for this dispatch.",
            );
            return;
        }
    }
    if !approve_l3(
        gated(config, model, &[name]),
        input["task"].as_str(),
        findings,
        approvals,
    ) {
        return;
    }
    let isolation = field(input, "isolation").unwrap_or("shared");
    if readonly
        && (isolation != "shared"
            || expanded(&input["runtimeMode"])
            || (has(tier, "isolation") && !super::contains(&tier["isolation"], isolation)))
    {
        block(
            findings,
            "reviewer-isolation",
            "Read-only Worker dispatch requires shared isolation and a restricted runtime.",
        );
        return;
    }
    if has(tier, "isolation") && !super::contains(&tier["isolation"], isolation) {
        advice(findings, "delegation-isolation", "");
    }
    let options = &target["options"];
    let effort_option = field(options, "reasoningEffort").or_else(|| {
        super::rows(options)
            .find(|option| option["id"] == "reasoningEffort")
            .and_then(|option| field(option, "value"))
    });
    effort(tier, effort_option, findings);
}

pub(super) fn native_dispatch(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) {
    if ctx.read_only() {
        findings.push(READ_ONLY);
        return;
    }
    let spawn = tool == "spawn_agent";
    let name = field(input, if spawn { "agent_type" } else { "subagent_type" }).filter(|name| {
        !matches!(
            *name,
            "general-purpose" | "Plan" | "Explore" | "claude" | "fork"
        )
    });
    let explicit = exact_field(input, "model");
    let config = ctx.config();
    let definition = name
        .and_then(|name| config["tiers"].get(name))
        .unwrap_or(&Value::Null);
    let expected = if exact_field(definition, "provider").is_some() || spawn {
        None
    } else if definition["harness"] == "codex" {
        field(definition, "claude_route")
    } else {
        exact_field(definition, "model")
    };
    let installed =
        expected.filter(|expected| name.is_some_and(|name| native_definition(ctx, name, expected)));
    let effective = if inherited(explicit) {
        if installed.is_none() {
            advice(findings, "inherited-model", "");
        }
        installed.or_else(|| {
            ctx.event
                .get("model")
                .and_then(Value::as_str)
                .and_then(nonblank)
        })
    } else {
        if name.is_some() && !spawn {
            advice(
                findings,
                "model-override",
                "An explicit model overrides the named Worker model.",
            );
        }
        explicit
    };
    let matching = match_tier(config, effective, None, None);
    let (selected, tier) = name
        .filter(|name| config["tiers"].get(name).is_some())
        .map(|name| (name, &config["tiers"][name]))
        .or(matching.tier)
        .unwrap_or(("", &Value::Null));
    if !config_ok(
        ctx,
        tier["access"] == "read-only" || name.is_some_and(|name| name.ends_with("-review")),
        findings,
    ) {
        return;
    }
    let brief = input[if spawn { "message" } else { "prompt" }].as_str();
    if !approve_l3(
        gated(config, effective, &[name, Some(selected)]),
        brief,
        findings,
        approvals,
    ) {
        return;
    }
    if tier["access"] == "read-only" {
        if spawn
            || installed.is_none()
            || explicit.is_some_and(|model| !inherited(Some(model)) && Some(model) != installed)
        {
            block(
                findings,
                "worker-config",
                "Could not verify the installed native reviewer definition.",
            );
            return;
        }
        if field(input, "isolation").is_some_and(|mode| mode != "shared") {
            block(
                findings,
                "reviewer-isolation",
                "Read-only Workers require shared isolation.",
            );
            return;
        }
    }
    if let Some(mode) = field(input, "isolation") {
        if has(tier, "isolation") && !super::contains(&tier["isolation"], mode) {
            advice(findings, "delegation-isolation", "");
        }
    }
    if ctx.profiles.is_some()
        && (selected.is_empty() || (!spawn && name.is_some() && installed.is_none()))
    {
        advice(findings, "delegation-tier", "");
    }
    if spawn {
        effort(tier, field(input, "reasoning_effort"), findings);
    }
}

pub(super) fn thread_model(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) {
    if ctx.read_only() {
        findings.push(READ_ONLY);
        return;
    }
    let configure = tool == "t3_thread_configure";
    if configure && !has(input, "modelSelection") {
        return;
    }
    advice(findings, "thread-launch-authority", "");
    if tool == "create_threads" {
        let threads = &input["threads"];
        if !threads
            .as_array()
            .is_some_and(|threads| !threads.is_empty())
        {
            advice(findings, "thread-launch", "");
        }
        for entry in super::rows(threads) {
            let target = &entry["target"];
            launch_model(
                ctx,
                target,
                target,
                entry["prompt"].as_str(),
                &entry["runtimeMode"],
                false,
                findings,
                approvals,
            );
        }
    } else {
        launch_model(
            ctx,
            input,
            &input["modelSelection"],
            (!configure).then(|| input["message"].as_str()).flatten(),
            &input["runtimeMode"],
            configure,
            findings,
            approvals,
        );
    }
}

fn launch_model(
    ctx: &Context<'_>,
    input: &Value,
    selection: &Value,
    brief: Option<&str>,
    mode: &Value,
    configure: bool,
    findings: &mut Findings,
    approvals: &mut Vec<Value>,
) {
    let model = exact_field(selection, "model");
    if !configure
        && (exact_field(input, "environmentId").is_none()
            || field(input, "projectId").is_none()
            || model.is_none())
    {
        advice(findings, "thread-launch", "");
    }
    if !config_ok(ctx, expanded(mode), findings) {
        return;
    }
    let ambient;
    let caller = if ctx.caller.get().is_some() {
        ctx.caller.get()
    } else if ctx.harness == "claude" && matches!(ctx.caller, super::state::Slot::Absent) {
        // A legacy Claude launch can inherit the ambient model. It cannot
        // inherit an enrollment or configure-model exception from that row.
        ambient = ctx.ambient_thread();
        ambient.get().filter(|row| {
            row.provider()
                .is_none_or(|provider| provider == "claude" || provider == "claudeAgent")
        })
    } else {
        None
    };
    let Some(model) = model.or_else(|| {
        (!configure)
            .then(|| caller.and_then(super::state::Thread::model))
            .flatten()
    }) else {
        block(
            findings,
            "worker-config",
            "Could not verify the effective T3 model. Select the model explicitly.",
        );
        return;
    };
    let policy = ctx.policy();
    let target_thread = configure
        .then(|| {
            field(input, "threadId").or_else(|| {
                (!has(input, "environmentId"))
                    .then(|| ctx.caller.get().map(|row| row.id.as_str()))
                    .flatten()
            })
        })
        .flatten();
    let reserved = super::rows(&policy["manager_models"])
        .filter_map(Value::as_str)
        .any(|entry| normalized(entry) == normalized(model));
    let provider = exact_field(selection, "provider");
    let exact_exception = ctx.native_authority()
        && target_thread.is_some_and(|thread| {
            exact_field(input, "environmentId")
                .is_none_or(|environment| Some(environment) == ctx.environment.as_deref())
                && exact_manager_model(policy, thread, model, provider)
        });
    if inherited(Some(model)) {
        block(
            findings,
            "worker-config",
            "Select the T3 thread model explicitly.",
        );
        return;
    }
    approve_l3(
        !exact_exception && (reserved || gated(ctx.config(), Some(model), &[])),
        brief,
        findings,
        approvals,
    );
}
