//! Read-only reporting distinguishes available code, installed files and active hooks.
mod policy;

use super::*;
use serde_json::json;

pub(super) fn verify(scope: &Scope, state: &State) -> Result<()> {
    ensure_runtime(scope, state)?;
    for (name, installed) in &state.artifacts {
        if !installed.matches(&scope.snapshot(name)?) {
            return Err(format!("managed file is missing or changed: {name}"));
        }
    }
    skills::verify(scope, state)?;
    skills::verify_instructions(scope, state)?;
    let (trust, _) = registration::verify(scope, state)?;
    if trust.is_empty() || trust.values().any(|value| value != "trusted") {
        return Err(
            "one or more managed Codex hooks need trust review; run awb status --verbose".into(),
        );
    }
    Ok(())
}

fn launcher_report(scope: &Scope, state: Option<&State>) -> Value {
    let mut aliases = serde_json::Map::new();
    for (name, local) in [("awb", BINARY), ("agent-workbench", ALIAS)] {
        let managed = match scope.snapshot(local) {
            Ok(Snapshot::Missing) => "missing",
            Ok(actual) => match state.and_then(|state| state.artifacts.get(local)) {
                Some(owned) if owned.matches(&actual) => "managed",
                Some(_) => "stale",
                None => "foreign",
            },
            Err(_) => "unsafe",
        };
        let candidates: Vec<_> = alias_paths(name)
            .into_iter()
            .enumerate()
            .map(|(index, path)| {
                let own_launcher = managed == "managed"
                    && fs::canonicalize(&path).ok().is_some_and(|resolved| {
                        fs::canonicalize(scope.home.join(local))
                            .is_ok_and(|installed| installed == resolved)
                    });
                let kind = if own_launcher
                    || state.is_some_and(|state| resolves_to(&path, &state.executable))
                {
                    if ephemeral(&path) {
                        "temporary"
                    } else {
                        "matching"
                    }
                } else if ephemeral(&path) {
                    "temporary"
                } else {
                    "foreign"
                };
                json!({"path":path,"kind":kind,"shadowed":index != 0})
            })
            .collect();
        aliases.insert(name.to_owned(), json!({
            "managed_path":scope.home.join(local),"managed_state":managed,"path_candidates":candidates
        }));
    }
    json!({
        "executable":env::current_exe().ok(),
        "path":state.map(|state| &state.executable),
        "version":state.map(|state| &state.release),
        "package_version":state.filter(|state| !state.artifacts.contains_key(BINARY)).map(|state| &state.release),
        "launchers":aliases
    })
}

pub(super) fn show(scope: &Scope, options: &Options, roster: Option<Result<Value>>) -> Result<i32> {
    let mut errors = Vec::new();
    let upgrade_pending = match pending_upgrade(scope) {
        Ok(value) => value,
        Err(error) => {
            errors.push(error);
            true
        }
    };
    let pending = match scope.snapshot(JOURNAL) {
        Ok(value) => value != Snapshot::Missing,
        Err(error) => {
            errors.push(error);
            true
        }
    };
    if upgrade_pending {
        errors.push("operator upgrade recovery required; run awb upgrade --recover".into());
    }
    if pending {
        errors.push("installation rollback pending; run awb install --recover".into());
    }
    let state = match load_state(scope) {
        Ok(value) => value,
        Err(error) => {
            errors.push(error);
            None
        }
    };
    let legacy = if state.is_none() {
        match legacy_state(scope) {
            Ok(value) => value,
            Err(error) => {
                errors.push(error);
                None
            }
        }
    } else {
        None
    };
    let mut trust = BTreeMap::new();
    let mut harnesses = BTreeSet::new();
    let mut native_settings = BTreeMap::new();
    if let Some(state) = &state {
        if let Err(error) = check_harness_homes(scope) {
            errors.push(error);
        }
        if let Err(error) = verify(scope, state) {
            errors.push(error);
        }
        if let Ok((actual_trust, registered)) = registration::verify(scope, state) {
            trust = actual_trust;
            harnesses = registered;
        }
        match context::status(scope, state) {
            Ok(report) => {
                for (client, settings) in &report {
                    for (key, status) in settings {
                        if *status != "applied" {
                            errors.push(format!("native {client} setting {key}: {status}"));
                        }
                    }
                }
                native_settings = report;
            }
            Err(error) => errors.push(error),
        }
    }
    let setup_state = if !errors.is_empty() {
        "partial"
    } else if state.is_some() {
        "applied"
    } else if legacy.is_some() {
        "legacy"
    } else {
        "missing"
    };
    let installed_release = state
        .as_ref()
        .map(|state| state.release.as_str())
        .or_else(|| {
            legacy
                .as_ref()
                .and_then(|(_, state)| state["release"].as_str())
        });
    let installed_version = state
        .as_ref()
        .map(|state| state.release.as_str())
        .or_else(|| {
            legacy
                .as_ref()
                .and_then(|(_, state)| state["version"].as_str())
        });
    let runtime = launcher_report(scope, state.as_ref());
    let roster = match roster {
        Some(Ok(roster)) => roster,
        Some(Err(error)) => json!({"roster":{"state":"unavailable","diagnostic":error}}),
        None => json!({}),
    };
    let policy = policy::Diagnostics::read(
        scope,
        options,
        state.as_ref(),
        legacy.as_ref().map(|(_, state)| state),
    );
    if options.json {
        let mut report = json!({
            "setup_state":setup_state, "setup_error":(!errors.is_empty()).then(|| errors.join("; ")),
            "available_version":VERSION, "available_release":VERSION,
            "installed_version":installed_version, "installed_release":installed_release,
            "installer":"rust", "state_file":scope.home.join(STATE), "runtime":runtime,
            "registered_harnesses":harnesses, "pending_recovery":pending || upgrade_pending,
            "codex_trust":trust, "native_settings":native_settings,
        });
        if let Some(fields) = roster.as_object() {
            report.as_object_mut().unwrap().extend(fields.clone());
        }
        policy.add_to(&mut report);
        println!("{report}");
    } else {
        println!("AWB version: {VERSION}");
        println!("Setup: {setup_state}");
        if let Some(release) = installed_release {
            println!("Installed release: {release}");
        }
        if let Some(state) = &state {
            println!("Registered executable: {}", state.executable.display());
        }
        for error in &errors {
            println!("Action needed: {error}");
        }
        policy.print();
        for detail in [
            &roster["roster"]["diagnostic"],
            &roster["identity_mode_error"],
            &roster["roster_enrolment_warning"],
            &roster["roster_recovery"],
            &roster["roster_last_failure"],
        ]
        .into_iter()
        .filter_map(Value::as_str)
        {
            println!("Roster: {detail}");
        }
        if let Some(state) = roster["roster"]["state"]
            .as_str()
            .filter(|state| options.verbose || *state == "invalid")
        {
            println!("Roster snapshot: {state}");
        }
        if roster["roster_stale"] == true && roster["roster"]["state"] == "valid" {
            println!("Roster snapshot is stale");
        }
        if options.verbose || trust.values().any(|status| status != "trusted") {
            for (label, status) in &trust {
                println!("Codex {label}: {status}");
            }
        }
        if options.verbose {
            for (client, settings) in &native_settings {
                for (key, status) in settings {
                    if *status == "applied" {
                        println!("Native {client} setting {key}: {status}");
                    }
                }
            }
        }
        for (name, launcher) in runtime["launchers"].as_object().unwrap() {
            let first = launcher["path_candidates"]
                .as_array()
                .and_then(|paths| paths.first());
            if let Some(path) = first.filter(|path| options.verbose || path["kind"] == "foreign") {
                println!(
                    "{name} on PATH: {} ({})",
                    path["path"].as_str().unwrap_or("invalid Unicode path"),
                    path["kind"].as_str().unwrap_or("unknown")
                );
            } else if options.verbose {
                println!(
                    "{name} managed launcher: {}",
                    launcher["managed_state"].as_str().unwrap_or("unknown")
                );
            }
        }
    }
    Ok(if setup_state == "applied" { 0 } else { 1 })
}
