//! Read-only inspection of agent policy drafts.

use policy::LayeredPolicy;
use schema::{Deny, Target};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Emit only the additional, scope-specific preflight. The caller keeps the
/// installed hooks and native permissions, and controls the registration.
pub(super) fn guard(
    harness: &str,
    role: &str,
    workspace: &str,
    file: &str,
    restrictions: &[&str],
    selected_home: Option<&str>,
    t3_run: Option<&str>,
) -> Result<Value, String> {
    if !cfg!(unix) || !matches!(harness, "claude" | "codex" | "antigravity") {
        return Err("workspace guards require Claude, Codex or Antigravity on Unix".into());
    }
    if t3_run.is_some_and(|run| !hooks::valid_t3_run_pin(harness, run)) {
        return Err("guard --t3-run requires a run ID and the Claude or Codex harness".into());
    }
    let canonical = |path: &str| -> Result<String, String> {
        std::fs::canonicalize(path)
            .map_err(|err| format!("{path}: {err}"))?
            .into_os_string()
            .into_string()
            .map_err(|_| "guard paths must be UTF-8".into())
    };
    let root = canonical(workspace)?;
    if !Path::new(&root).is_dir() {
        return Err("expected a workspace directory".into());
    }
    let file = canonical(file)?;
    let layers = restrictions
        .iter()
        .map(|s| canonical(s))
        .collect::<Result<Vec<_>, _>>()?;
    let layers: Vec<_> = layers.iter().map(String::as_str).collect();
    let mut paths = BTreeSet::from([file.as_str()]);
    if layers.iter().any(|layer| !paths.insert(*layer)) {
        return Err("the same policy file cannot be pinned twice".into());
    }
    let (base, restrictions) = policy::load_layers(Path::new(&file), &layers)?;
    if role.starts_with('-') || !base.agents.contains_key(role) {
        return Err("expected an existing role without a leading dash".into());
    }
    let policy = LayeredPolicy::new(base, restrictions)?;
    if t3_run.is_some()
        && !policy
            .configured_run(role)
            .is_some_and(|choice| hooks::uses_t3_run(harness, choice))
    {
        return Err("guard --t3-run requires a role configured for that harness via T3".into());
    }
    let digest = policy.digest()?;
    let exe = std::env::current_exe().map_err(|err| err.to_string())?;
    let exe = exe.to_str().ok_or("guard executable path must be UTF-8")?;
    let mut args = vec![exe, "hook", harness];
    if let Some(home) = selected_home {
        if !Path::new(home).is_absolute() {
            return Err("guard --home requires an absolute path".into());
        }
        args.extend(["--home", home]);
    }
    if let Some(run) = t3_run {
        args.extend(["--t3-run", run]);
    }
    args.extend(["--guard", &digest, role, &root, &file]);
    let command = args
        .into_iter()
        .chain(layers)
        .map(|s| {
            if s.chars().any(char::is_control) {
                return Err("guard arguments cannot contain control characters");
            }
            Ok(format!("'{}'", s.replace('\'', "'\\''")))
        })
        .collect::<Result<Vec<_>, _>>()?
        .join(" ");
    let guard = json!([{"matcher":".*", "hooks":[{"type":"command", "command":command}]}]);
    Ok(if harness == "antigravity" {
        json!({"enabled":true, "PreToolUse":guard})
    } else {
        json!({"hooks":{"PreToolUse":guard}})
    })
}

pub(super) fn check(path: &Path, restriction_paths: &[&str]) -> Result<Value, String> {
    let (base, restrictions) = policy::load_layers(path, restriction_paths)?;

    let roles: Vec<_> = base.agents.keys().cloned().collect();
    let named: BTreeMap<_, _> = base
        .resources
        .iter()
        .map(|(name, target)| (name, &target.type_name))
        .collect();
    let mut task_selectors = BTreeSet::new();
    for layer in std::iter::once(&base).chain(&restrictions) {
        for agent in layer.agents.values() {
            let targets = agent
                .can
                .iter()
                .flatten()
                .flat_map(|grant| grant.resource.iter())
                .chain(agent.deny.iter().filter_map(|deny| match deny {
                    Deny::Scoped(scoped) => Some(&scoped.resource),
                    _ => None,
                }))
                .chain(agent.rules.values().map(|rule| &rule.resource));
            task_selectors.extend(targets.filter_map(|target| match target {
                Target::Task(selector) => Some(selector),
                Target::Named(_) => None,
            }));
        }
    }
    let mut summary = json!({
        "status": "draft-only",
        "file": path.display().to_string(),
        "restrictions": restriction_paths,
        "roles": roles,
        "targets": {"named": named, "taskSelectors": task_selectors},
    });
    let policy = LayeredPolicy::new(base, restrictions).map_err(|err| {
        let inputs = std::iter::once(path.display().to_string())
            .chain(restriction_paths.iter().map(|file| (*file).to_owned()))
            .collect::<Vec<_>>()
            .join(", ");
        format!("{inputs}: {err}")
    })?;
    summary["digest"] = json!(policy
        .digest()
        .map_err(|err| format!("{}: {err}", path.display()))?);
    // Options are provider-specific and can contain private values.
    let runs: BTreeMap<_, _> = roles
        .iter()
        .map(|role| {
            let run = policy.configured_run(role).map(|run| {
                json!({
                    "via": run.via.as_deref().unwrap_or("native"),
                    "instance": run.instance,
                    "harness": run.harness,
                    "llmProvider": run.llm_provider,
                    "model": run.model,
                    "optionNames": run.options.keys().collect::<Vec<_>>(),
                })
            });
            (role, run)
        })
        .collect();
    summary["runs"] = json!(runs);
    Ok(summary)
}
