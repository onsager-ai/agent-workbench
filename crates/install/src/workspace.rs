//! Ownership of explicitly registered Antigravity workspace hooks.
use super::*;
use serde_json::json;

const KEY: &str = "agent-workbench";
const HOOKS: &str = ".agents/hooks.json";
// The v0.3.5 installer used the v0.6.0 native matcher, including read tools.
// The last JavaScript installer omitted those tools.
pub(super) const LEGACY_MATCHER: &str = concat!(
    "^(write_file|edit_file|create_file|delete_file|file_delete|client_edit_file|",
    "schedule|manage_task|manage_subagents|run_command|write_to_file|replace_file_content|",
    "multi_replace_file_content|generate_image|",
    "mcp_t3-code_(delegate_task|t3_thread_(list|read|send|launch|configure)|create_threads|schedule_task|",
    "watch_pull_request|(t3_)?preview_.+)|invoke_subagent|define_subagent|swarm|run_workflow|",
    "(?:mcp_t3-code_)?t3_environment_(?:un)?link|t3_thread_send|ask_question|",
    "(?:mcp_t3-code_)?request_secret|mcp_t3-code_tool_call|call_mcp_tool|",
    "mcp_t3-code_(?:run_scheduled_task_now|delete_scheduled_task))$",
);

fn relative_workspace<'a>(home: &Path, root: &'a Path) -> Result<&'a Path> {
    let relative = root.strip_prefix(home).map_err(|_| {
        format!(
            "Antigravity workspace is outside the selected home: {}",
            root.display()
        )
    })?;
    if relative.as_os_str().is_empty()
        || !relative
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
        || home
            .join(relative.components().collect::<PathBuf>())
            .as_os_str()
            != root.as_os_str()
        || path_text(root)?.contains('\0')
    {
        return Err(format!(
            "invalid Antigravity workspace path: {}",
            root.display()
        ));
    }
    Ok(relative)
}

fn hook_path(home: &Path, root: &Path) -> Result<PathBuf> {
    let relative = relative_workspace(home, root)?.join(HOOKS);
    checked(home, &path_text(&relative)?, false)?;
    Ok(relative)
}

fn owner_path(root: &Path) -> Result<PathBuf> {
    let identity = hash(path_text(root)?.as_bytes());
    Ok(Path::new(LEGACY_ANTIGRAVITY_DIR).join(format!("{identity}.json")))
}

pub(super) fn legacy_inventory(scope: &Scope) -> Result<BTreeSet<PathBuf>> {
    let dir = checked_path(&scope.home, LEGACY_ANTIGRAVITY_DIR, false, true)?;
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(error) => return Err(io_err(&dir, error)),
    };
    entries
        .map(|entry| entry.map_err(|error| io_err(&dir, error)))
        .filter_map(|entry| match entry {
            Ok(entry) if entry.file_name().to_string_lossy().ends_with(".json") => {
                Some(Ok(Path::new(LEGACY_ANTIGRAVITY_DIR).join(entry.file_name())))
            }
            Ok(_) => None,
            Err(error) => Some(Err(error)),
        })
        .collect()
}

fn legacy_record(scope: &Scope, relative: &Path) -> Result<(PathBuf, Value, Snapshot)> {
    let label = path_text(relative)?;
    let file = checked(&scope.home, &label, false)?;
    let before = read_snapshot(&file, FILE_LIMIT)?;
    let record = document(&before, &label)?;
    let invalid = || {
        format!(
            "invalid legacy Antigravity ownership record: {}",
            file.display()
        )
    };
    let workspace = PathBuf::from(record["workspace"].as_str().ok_or_else(invalid)?);
    let group = &record["group"];
    let entry = &group["PreToolUse"][0];
    let handler = &entry["hooks"][0];
    let matcher = entry["matcher"].as_str().ok_or_else(invalid)?;
    let command = handler["command"].as_str().ok_or_else(invalid)?;
    let quote = registration::shell_quote;
    let adapter = scope
        .home
        .join(".agents/skills/orchestrate-harnesses/scripts/policy-hook");
    let workers = scope.home.join(".local/state/agent-workbench/workers.json");
    let suffix = format!(
        " {} --host antigravity --workers {}",
        quote(&path_text(&adapter)?),
        quote(&path_text(&workers)?)
    );
    let node = command.strip_suffix(&suffix).ok_or_else(invalid)?;
    let executable = node
        .strip_prefix('\'')
        .and_then(|value| value.strip_suffix('\''))
        .map_or_else(|| node.to_owned(), |value| value.replace("'\"'\"'", "'"));
    // In addition to matching what was written on disk, require the exact shape
    // and shell quoting emitted by the legacy installer.
    if !workspace.is_absolute()
        || owner_path(&workspace)? != relative
        || !matches!(
            matcher,
            LEGACY_MATCHER | registration::ANTIGRAVITY_MATCHER_V060
        )
        || !Path::new(&executable).is_absolute()
        || executable.contains('\0')
        || quote(&executable) != node
        || record
            != json!({
                "schema":1,
                "workspace":workspace,
                "group":{"enabled":true,"PreToolUse":[{"matcher":matcher,"hooks":[{"type":"command","command":command}]}]}
            })
    {
        return Err(invalid());
    }
    Ok((workspace, group.clone(), before))
}

pub(super) fn selected_legacy(
    scope: &Scope,
    options: &Options,
) -> Result<Option<(Value, Snapshot)>> {
    let entries = legacy_inventory(scope)?;
    let Some(record) = entries.first() else {
        return Ok(None);
    };
    if entries.len() != 1 {
        return Err(
            "migrate multiple registered Antigravity workspaces with the Linux operator upgrade"
                .into(),
        );
    }
    let selected = scope
        .workspace
        .as_ref()
        .filter(|_| options.antigravity)
        .ok_or(
        "a legacy Antigravity workspace is registered; specify it with --antigravity --workspace",
    )?;
    let (root, group, before) = legacy_record(scope, record)?;
    if path_text(&root)? != path_text(selected)? {
        return Err(
            "the selected workspace does not match the legacy Antigravity registration".into(),
        );
    }
    Ok(Some((group, before)))
}

pub(super) fn validate_state(scope: &Scope, state: &State) -> Result<()> {
    for root in &state.antigravity_workspaces {
        relative_workspace(&scope.home, root)?;
        if state.antigravity.is_some() && state.workspace.as_ref() == Some(root) {
            return Err("duplicate Antigravity workspace ownership".into());
        }
    }
    Ok(())
}

fn owned_group(before: &Snapshot, path: &Path, expected: &Value) -> Result<Value> {
    let current = document(before, &path_text(path)?)?;
    if current.get(KEY) != Some(expected) {
        return Err(format!(
            "Antigravity workspace registration is missing or edited: {}",
            path.display()
        ));
    }
    Ok(current)
}

pub(super) fn verify(scope: &Scope, state: &State) -> Result<()> {
    let expected = registration::implicit_antigravity(scope, state, &state.executable)?;
    for root in &state.antigravity_workspaces {
        let path = scope.home.join(hook_path(&scope.home, root)?);
        owned_group(&read_snapshot(&path, FILE_LIMIT)?, &path, &expected)?;
    }
    Ok(())
}

pub(super) fn plan_selected(
    scope: &Scope,
    state: &mut State,
    uninstall: bool,
    changes: &mut Vec<Change>,
) -> Result<()> {
    let root = scope.workspace.as_ref().ok_or("select a workspace")?;
    let path = scope.home.join(hook_path(&scope.home, root)?);
    let before = read_snapshot(&path, FILE_LIMIT)?;
    let expected = registration::implicit_antigravity(scope, state, &state.executable)?;
    let mut current = owned_group(&before, &path, &expected)?;
    if uninstall {
        current.as_object_mut().unwrap().remove(KEY);
        changes.push(Change {
            target: ANTIGRAVITY.into(),
            after: Snapshot::file(&json_bytes(&current)?, before.file_mode(0o600)),
            before,
        });
        state.antigravity_workspaces.remove(root);
    }
    Ok(())
}

pub(super) fn report(scope: &Scope, state: &State) -> BTreeMap<PathBuf, &'static str> {
    let mut report = BTreeMap::new();
    if let (Some(root), Some(expected)) = (&state.workspace, &state.antigravity) {
        let workspace = Scope {
            home: scope.home.clone(),
            workspace: Some(root.clone()),
        };
        report.insert(
            root.clone(),
            registration_status(workspace.snapshot(ANTIGRAVITY), expected),
        );
    }
    if let Ok(expected) = registration::implicit_antigravity(scope, state, &state.executable) {
        for root in &state.antigravity_workspaces {
            let snapshot = hook_path(&scope.home, root)
                .and_then(|path| read_snapshot(&scope.home.join(path), FILE_LIMIT));
            report.insert(root.clone(), registration_status(snapshot, &expected));
        }
    }
    report
}

fn registration_status(snapshot: Result<Snapshot>, expected: &Value) -> &'static str {
    match snapshot.and_then(|snapshot| document(&snapshot, HOOKS)) {
        Ok(root) => match root.get(KEY) {
            Some(group) if group == expected => "applied",
            Some(_) => "edited",
            None => "missing",
        },
        Err(_) => "unsafe",
    }
}

#[cfg(target_os = "linux")]
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OperatorTargets {
    pub roots: BTreeSet<PathBuf>,
    pub legacy: bool,
}

#[cfg(target_os = "linux")]
impl OperatorTargets {
    pub(super) fn paths(&self, home: &Path) -> Result<BTreeMap<PathBuf, bool>> {
        if self.roots.is_empty() {
            return Err("empty Antigravity workspace transaction".into());
        }
        let mut paths = BTreeMap::new();
        for root in &self.roots {
            let relative = relative_workspace(home, root)?;
            paths.insert(relative.join(HOOKS), false);
            if self.legacy {
                paths.insert(owner_path(root)?, true);
            }
        }
        Ok(paths)
    }
}

#[cfg(target_os = "linux")]
pub(super) fn plan_operator(
    scope: &Scope,
    state: &mut State,
    prior_executable: &Path,
    legacy_records: Option<&BTreeSet<PathBuf>>,
    changes: &mut Vec<Change>,
) -> Result<Option<OperatorTargets>> {
    if state.copilot.is_some() {
        return Err("operator upgrade does not migrate Copilot workspace registrations".into());
    }
    let next = registration::desired_antigravity(scope, &state.executable)?;
    let mut roots = BTreeSet::new();
    if let Some(records) = legacy_records {
        for record in records {
            let (root, group, before) = legacy_record(scope, record)?;
            replace_owned(scope, &root, &group, &next, changes)?;
            changes.push(Change {
                target: path_text(record)?,
                before,
                after: Snapshot::Missing,
            });
            roots.insert(root);
        }
        state.antigravity_workspaces = roots.clone();
    } else {
        if !state.antigravity_workspaces.is_empty() {
            let expected = registration::implicit_antigravity(scope, state, prior_executable)?;
            for root in &state.antigravity_workspaces {
                replace_owned(scope, root, &expected, &next, changes)?;
            }
            roots.extend(state.antigravity_workspaces.iter().cloned());
        }
        if let (Some(root), Some(expected)) = (&state.workspace, &state.antigravity) {
            replace_owned(scope, root, expected, &next, changes)?;
            roots.insert(root.clone());
            state.antigravity = Some(next);
        }
    }
    Ok((!roots.is_empty()).then_some(OperatorTargets {
        roots,
        legacy: legacy_records.is_some(),
    }))
}

#[cfg(target_os = "linux")]
fn replace_owned(
    scope: &Scope,
    root: &Path,
    expected: &Value,
    next: &Value,
    changes: &mut Vec<Change>,
) -> Result<()> {
    let target = hook_path(&scope.home, root)?;
    let path = scope.home.join(&target);
    let before = read_snapshot(&path, FILE_LIMIT)?;
    let mut current = owned_group(&before, &path, expected)?;
    let after = if expected == next {
        before.clone()
    } else {
        current[KEY] = next.clone();
        Snapshot::file(&json_bytes(&current)?, before.file_mode(0o600))
    };
    changes.push(Change {
        target: path_text(&target)?,
        before,
        after,
    });
    Ok(())
}
