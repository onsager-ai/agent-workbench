use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::artifact::{self, Artifact, Tree, PLATFORM_BIN, UNIVERSAL_BIN};
use super::journal::{self, Identity, Output};
use super::operator::Request;
use super::{digest, hex, Binding, Error, Host, Result, PUBLIC_SKILLS, SOURCE};

const SKILL_ROOT: &str = ".agents/skills";
const PUBLIC_DATA: &str = "share/awb/skills";
const ALIASES: [&str; 2] = ["awb", "agent-workbench"];

#[derive(Default, Serialize)]
pub(super) struct Observations {
    paths: BTreeMap<PathBuf, Identity>,
    files: BTreeMap<PathBuf, String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    external_config: Vec<crate::migration::Input>,
    #[serde(skip_serializing_if = "Option::is_none")]
    legacy_workspace_records: Option<BTreeSet<PathBuf>>,
}

impl Observations {
    fn remember(&mut self, home: &Path, relative: impl AsRef<Path>) -> Result<Identity> {
        let relative = relative.as_ref();
        let actual = journal::identity(home, relative)?;
        if self
            .paths
            .get(relative)
            .is_some_and(|expected| *expected != actual)
        {
            return Err(Error::path(
                "upgrade review invalidated by a change",
                &home.join(relative),
            ));
        }
        self.paths.insert(relative.to_owned(), actual.clone());
        Ok(actual)
    }

    fn bind_file(&mut self, file: &Path, sha: &str) -> Result<()> {
        let path = if file.is_absolute() {
            file.to_owned()
        } else {
            env::current_dir()?.join(file)
        };
        if self
            .files
            .get(&path)
            .is_some_and(|expected| expected != sha)
        {
            return Err(Error::path("inputs disagree on the file's checksum", file));
        }
        self.files.insert(path, sha.to_owned());
        Ok(())
    }

    pub fn verify_retained(&self, home: &Path, entries: &[journal::Entry]) -> Result<()> {
        for input in &self.external_config {
            input.verify(home)?;
        }
        for (path, expected) in &self.paths {
            if !entries
                .iter()
                .any(|entry| path.starts_with(&entry.target) || entry.target.starts_with(path))
                && journal::identity(home, path)? != *expected
            {
                return Err(Error::path(
                    "retained upgrade input changed during activation",
                    &home.join(path),
                ));
            }
        }
        self.verify_workspace_records(home, entries)?;
        Ok(())
    }

    pub fn verify(&self, home: &Path) -> Result<()> {
        self.verify_workspace_records(home, &[])?;
        for input in &self.external_config {
            input.verify(home)?;
        }
        for (path, expected) in &self.paths {
            if journal::identity(home, path)? != *expected {
                return Err(Error::path(
                    "upgrade review invalidated by a change",
                    &home.join(path),
                ));
            }
        }
        for (file, expected) in &self.files {
            if digest(&journal::read_regular(file, journal::MAX_FILE)?) != *expected {
                return Err(Error::path("upgrade input checksum changed", file));
            }
        }
        Ok(())
    }

    fn verify_workspace_records(&self, home: &Path, entries: &[journal::Entry]) -> Result<()> {
        let Some(mut expected) = self.legacy_workspace_records.clone() else {
            return Ok(());
        };
        for entry in entries {
            if entry.target.parent() == Some(Path::new(crate::LEGACY_ANTIGRAVITY_DIR)) {
                if entry.after == Identity::Absent {
                    expected.remove(&entry.target);
                } else {
                    expected.insert(entry.target.clone());
                }
            }
        }
        let scope = crate::Scope {
            home: home.to_owned(),
            workspace: None,
        };
        if crate::workspace::legacy_inventory(&scope)? != expected {
            return Err(Error::message(
                "legacy Antigravity ownership records changed during upgrade",
            ));
        }
        Ok(())
    }
}

pub(super) struct Plan {
    pub binding: Binding,
    pub observations: Observations,
    pub outputs: BTreeMap<PathBuf, Output>,
    pub approvals: Vec<(String, String)>,
    native_root: PathBuf,
    old_root: PathBuf,
    package: BTreeMap<PathBuf, Identity>,
    local_only: bool,
    executable: String,
    search: OsString,
}

impl Plan {
    fn launcher_dir(&self, home: &Path) -> PathBuf {
        if self.local_only {
            home.join(".local/bin")
        } else {
            home.join(&self.binding.prefix).join("bin")
        }
    }

    pub fn verify_inputs(&self, home: &Path) -> Result<()> {
        self.observations.verify(home)?;
        self.verify_path(home)
    }

    fn verify_path(&self, home: &Path) -> Result<()> {
        path_owners(home, &self.binding.prefix, &self.search)
    }

    pub fn probe_installed(&self, home: &Path, work: &journal::Work) -> Result<()> {
        let sandbox = tempfile::Builder::new()
            .prefix("probe-")
            .tempdir_in(home.join(&work.rel))?;
        let scratch = sandbox.path();
        for name in ALIASES {
            let executable = self.launcher_dir(home).join(name);
            let output = Command::new(&executable)
                .arg("--version")
                .env_clear()
                .env("HOME", scratch)
                .current_dir(scratch)
                .stdin(Stdio::null())
                .output()?;
            if !output.status.success()
                || std::str::from_utf8(&output.stdout).ok().map(str::trim)
                    != Some(self.binding.version.as_str())
            {
                return Err(Error::path(
                    "activated launcher reported the wrong version",
                    &executable,
                ));
            }
        }
        let executable = self.launcher_dir(home).join("awb");
        let allowed = hook_probe(&executable, scratch, "git status --short")?;
        let denied = hook_probe(&executable, scratch, "awb upgrade --recover")?;
        if allowed["hookSpecificOutput"]["permissionDecision"] == "deny"
            || denied["hookSpecificOutput"]["permissionDecision"] != "deny"
        {
            return Err(Error::message(
                "isolated runtime did not enforce the expected operator policy",
            ));
        }
        let pending = scratch.join(journal::PENDING);
        fs::create_dir_all(pending.parent().expect("pending marker has a parent"))?;
        fs::write(pending, b"operator verification fixture")?;
        let blocked = hook_probe(&executable, scratch, "git status --short")?;
        if blocked["hookSpecificOutput"]["permissionDecision"] != "deny" {
            return Err(Error::message(
                "isolated runtime did not block requests while recovery was pending",
            ));
        }
        Ok(())
    }

    pub fn verify_installed(&self, home: &Path) -> Result<()> {
        let active = installed_files(home, &self.native_root)?;
        if active != self.package {
            return Err(Error::path(
                "activated native npm package differs from the verified artifact",
                &home.join(&self.native_root),
            ));
        }
        if !installed_files(home, &self.old_root)?.is_empty() {
            return Err(Error::path(
                "legacy npm package remains active",
                &home.join(&self.old_root),
            ));
        }
        let scope = crate::Scope {
            home: home.to_owned(),
            workspace: None,
        };
        let state = crate::load_state(&scope)?.ok_or("activated native install state is absent")?;
        if state.release != self.binding.version || state.executable_hash != self.executable {
            return Err(Error::message(
                "activated native install state has the wrong release or binary",
            ));
        }
        verify_native(
            &scope,
            &state,
            &home.join(&self.native_root).join(PLATFORM_BIN),
        )?;
        for name in ALIASES {
            let link = self.launcher_dir(home).join(name);
            let expected = if self.local_only {
                home.join(crate::BINARY)
            } else {
                home.join(&self.native_root).join(PLATFORM_BIN)
            };
            if fs::canonicalize(link)? != expected {
                return Err(Error::message(
                    "activated launcher points outside the verified runtime",
                ));
            }
        }
        self.verify_path(home)
    }
}

fn hook_probe(executable: &Path, scratch: &Path, command: &str) -> Result<Value> {
    let event = json!({
        "hook_event_name":"PreToolUse",
        "tool_name":"exec_command",
        "tool_input":{"command":command},
        "cwd":scratch,
        "session_id":"operator-upgrade-check"
    });
    let mut child = Command::new(executable)
        .args(["hook", "codex"])
        .env_clear()
        .env("HOME", scratch)
        .current_dir(scratch)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().expect("hook probe stdin is piped");
    let written = input.write_all(&serde_json::to_vec(&event)?);
    drop(input);
    let output = child.wait_with_output()?;
    written?;
    if !output.status.success() {
        return Err(Error::message(
            "isolated native runtime hook exited unsuccessfully",
        ));
    }
    if output.stdout.is_empty() {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}

fn files_expected(tree: &Tree, launcher: &str) -> BTreeMap<PathBuf, Identity> {
    tree.iter()
        .map(|(path, content)| {
            // npm makes the declared bin executable when linking both aliases.
            // The v0.3 and v0.4 tarballs shipped that file as 0644.
            let mode = match (launcher, content.mode) {
                (artifact::LEGACY_BIN, 0o644) if path == Path::new(launcher) => 0o755,
                _ => content.mode,
            };
            (
                path.clone(),
                Identity::File {
                    sha256: digest(&content.bytes),
                    mode,
                },
            )
        })
        .collect()
}

fn walk_files(
    home: &Path,
    root: &Path,
    base: &Path,
    result: &mut BTreeMap<PathBuf, Identity>,
) -> Result<()> {
    for entry in fs::read_dir(home.join(root))? {
        let entry = entry?;
        let name = entry.file_name();
        let next = root.join(name);
        if entry.file_type()?.is_dir() {
            walk_files(home, &next, base, result)?;
        } else {
            let rel = next
                .strip_prefix(base)
                .expect("enumerated path is below package root");
            let value = journal::identity(home, &next)?;
            if !matches!(value, Identity::File { .. }) {
                return Err(Error::path("unexpected foreign npm file", &home.join(next)));
            }
            result.insert(rel.to_owned(), value);
        }
    }
    Ok(())
}

fn installed_files(home: &Path, root: &Path) -> Result<BTreeMap<PathBuf, Identity>> {
    match journal::identity(home, root)? {
        Identity::Absent => Ok(BTreeMap::new()),
        Identity::Directory { .. } => {
            let mut files = BTreeMap::new();
            walk_files(home, root, root, &mut files)?;
            Ok(files)
        }
        _ => Err(Error::path(
            "expected an owned npm module directory",
            &home.join(root),
        )),
    }
}

fn path_owners(home: &Path, prefix: &Path, search: &OsStr) -> Result<()> {
    for directory in env::split_paths(search) {
        let directory = if directory.as_os_str().is_empty() {
            env::current_dir()?
        } else {
            directory
        };
        let Ok(directory) = fs::canonicalize(directory) else {
            continue;
        };
        for name in ALIASES {
            let file = directory.join(name);
            match fs::metadata(&file) {
                Ok(meta) if meta.is_file() && meta.mode() & 0o111 != 0 => {
                    if directory != home.join(prefix).join("bin")
                        && directory != home.join(".local/bin")
                    {
                        return Err(Error::path("unexpected launcher on PATH", &file));
                    }
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(Error::at(&file, error)),
            }
        }
    }
    Ok(())
}

fn prefix(home: &Path, requested: &Path) -> Result<PathBuf> {
    let relative = requested
        .strip_prefix(home)
        .map_err(|_| Error::path("npm prefix must be inside the selected home", requested))?;
    if !journal::relative(relative)
        || relative == Path::new(".local")
        || [
            ".agents",
            ".awb",
            ".claude",
            ".codex",
            ".gemini",
            ".config",
            ".local/bin",
            ".local/state",
        ]
        .iter()
        .any(|protected| relative.starts_with(protected))
    {
        return Err(Error::path(
            "choose a distinct npm prefix outside protected install state",
            requested,
        ));
    }
    // Inspect the directory and its ancestors without walking unrelated files in the prefix.
    match journal::existing_dir(home, relative) {
        Ok(true) => Ok(relative.to_owned()),
        Ok(false) => Err(Error::path("npm prefix must already exist", requested)),
        Err(error) => Err(error),
    }
}

fn installed_alias_is(home: &Path, path: &Path, package_root: &Path, binary: &str) -> Result<bool> {
    if !matches!(journal::identity(home, path)?, Identity::Link { .. }) {
        return Ok(false);
    }
    Ok(fs::canonicalize(home.join(path))? == home.join(package_root).join(binary))
}

pub(super) fn plan_config(
    scope: &crate::Scope,
    config_file: &Path,
    observations: &mut Observations,
) -> Result<crate::migration::Plan> {
    let mut plan = crate::migration::plan(scope, config_file)?;
    plan.reject_config_alias(scope)?;
    for input in &plan.inputs {
        let Ok(relative) = input.path.strip_prefix(&scope.home) else {
            input.verify(&scope.home)?;
            if input.path.to_str().is_none() {
                return Err(Error::path(
                    "pinned upgrade config inputs require UTF-8 paths",
                    &input.path,
                ));
            }
            observations.external_config.push(input.clone());
            continue;
        };
        let expected = match &input.fingerprint {
            None => Identity::Absent,
            Some(crate::Fingerprint::File { sha256, mode }) => Identity::File {
                sha256: sha256.clone(),
                mode: *mode,
            },
            Some(crate::Fingerprint::Link { .. }) => {
                unreachable!("migration observes regular files")
            }
        };
        if observations.remember(&scope.home, relative)? != expected {
            return Err(Error::message(
                "configuration changed while planning migration",
            ));
        }
    }
    Ok(plan)
}

fn lock_pin(record: &Value) -> Option<&str> {
    [record["commit"].as_str(), record["ref"].as_str()]
        .into_iter()
        .flatten()
        .find(|pin| hex(pin, 40))
}

fn local_checkout_source(source: &str) -> bool {
    // Validate the recorded URL lexically. The installed files are the only skill input.
    if !source.starts_with("file:///") {
        return false;
    }
    let Ok(url) = url::Url::parse(source) else {
        return false;
    };
    let Ok(path) = url.to_file_path() else {
        return false;
    };
    path.to_str()
        .and_then(|path| path.strip_prefix('/'))
        .is_some_and(|path| journal::relative(Path::new(path)))
        && url::Url::from_file_path(&path).is_ok_and(|canonical| canonical.as_str() == source)
}

fn check_personal(
    home: &Path,
    request: &Request,
    lock: &Value,
    observations: &mut Observations,
    name: Option<&str>,
) -> Result<()> {
    let Some(name) = name else {
        if request.personal.is_some() {
            return Err(Error::message(
                "--personal requires an existing configured personal skill",
            ));
        }
        return Ok(());
    };
    let requested = request
        .personal
        .as_deref()
        .ok_or("supply --personal for the configured personal skill")?;
    if PUBLIC_SKILLS.contains(&name) {
        return Err(Error::message(
            "configured personal skill is a public AWB skill",
        ));
    }
    let record = &lock["skills"][name];
    let source = record["source"].as_str();
    let local = record["sourceType"] == "git";
    let supported = if local {
        source.is_some_and(|source| record["sourceUrl"] == source && local_checkout_source(source))
    } else {
        record["sourceType"] == "github"
            && source
                .and_then(|source| source.split_once('/'))
                .is_some_and(|(owner, repo)| {
                    [owner, repo].into_iter().all(|part| {
                        !part.is_empty()
                            && part != "."
                            && part != ".."
                            && part.bytes().all(|byte| {
                                byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')
                            })
                    })
                })
    };
    if !supported {
        return Err(Error::message("unsupported personal skill ownership"));
    }
    let skill_path = record["skillPath"]
        .as_str()
        .ok_or("personal skill lock has no path")?;
    let skill_file = Path::new(skill_path);
    if !journal::relative(skill_file)
        || (local
            && skill_path
                .bytes()
                .any(|byte| matches!(byte, b'\\' | b':') || byte.is_ascii_control()))
        || skill_file.file_name().and_then(|file| file.to_str()) != Some("SKILL.md")
    {
        return Err(Error::message("invalid personal skill source path"));
    }
    let pinned = lock_pin(record)
        .ok_or("personal skill needs a verified immutable installed pin before native upgrade")?;
    if local
        && ["commit", "ref"]
            .iter()
            .any(|key| record.get(*key).is_some_and(|value| value != pinned))
    {
        return Err(Error::message(
            "installed personal skill commit and ref must agree on the immutable pin",
        ));
    }
    if request
        .previous_personal
        .as_deref()
        .is_some_and(|previous| previous != pinned)
    {
        return Err(Error::message(
            "--previous-personal conflicts with the installed skill pin",
        ));
    }
    if requested != pinned {
        return Err(Error::message("personal skill changes require authenticated content staging; supply the installed pin to retain the skill"));
    }
    let path = Path::new(SKILL_ROOT).join(name);
    if !matches!(
        observations.remember(home, &path)?,
        Identity::Directory { .. }
    ) || (local
        && !matches!(
            observations.remember(home, path.join("SKILL.md"))?,
            Identity::File { .. }
        ))
    {
        return Err(Error::message("configured personal skill is missing"));
    }
    Ok(())
}

pub(super) fn rollback_observations(home: &Path, binding: &Binding) -> Result<Observations> {
    let scope = crate::Scope {
        home: home.to_owned(),
        workspace: None,
    };
    let state = crate::load_state(&scope)?.ok_or("completed native installation is missing")?;
    crate::status::verify(&scope, &state)?;
    let mut observations = Observations::default();
    observe_setup(home, &mut observations)?;
    if let Some(workspaces) = &binding.antigravity {
        for path in workspaces.paths(home)?.keys() {
            observations.remember(home, path)?;
        }
        if workspaces.legacy {
            observations.legacy_workspace_records = Some(Default::default());
            observations.verify_workspace_records(home, &[])?;
        }
    }
    Ok(observations)
}

fn observe_setup(home: &Path, observations: &mut Observations) -> Result<()> {
    for path in [
        crate::STATE,
        crate::LEGACY,
        crate::LEGACY_ARCHIVE,
        crate::SKILL_LOCK,
        crate::SHARED,
        crate::CLAUDE_DOC,
        crate::CODEX_DOC,
        crate::GEMINI_DOC,
        crate::CLAUDE,
        crate::CODEX,
        crate::CODEX_TOML,
        crate::BINARY,
        crate::ALIAS,
        ".codex/AGENTS.override.md",
        ".local/state/agent-workbench/workers.json",
    ] {
        observations.remember(home, path)?;
    }
    Ok(())
}

fn verify_native(scope: &crate::Scope, state: &crate::State, package_binary: &Path) -> Result<()> {
    if state.executable == scope.home.join(crate::BINARY) {
        if !matches!(state.artifacts.get(crate::BINARY), Some(crate::Fingerprint::File { sha256, .. }) if sha256 == &state.executable_hash)
            || !matches!(state.artifacts.get(crate::ALIAS), Some(crate::Fingerprint::Link { target }) if target == Path::new("awb"))
        {
            return Err(Error::message(
                "native installation does not use both managed launcher paths",
            ));
        }
    } else if state.executable != package_binary
        || scope.snapshot(crate::BINARY)? != crate::Snapshot::Missing
        || scope.snapshot(crate::ALIAS)? != crate::Snapshot::Missing
    {
        return Err(Error::message(
            "native runtime is outside the selected npm prefix or has conflicting local launchers",
        ));
    }
    Ok(crate::status::verify(scope, state)?)
}

fn verify_legacy(home: &Path, legacy: &Value, observations: &mut Observations) -> Result<()> {
    let paths = [
        ".agents/skills/orchestrate-harnesses/scripts/policy-hook",
        ".agents/skills/orchestrate-harnesses/scripts/policy-hook.mjs",
    ];
    let expected = legacy["hook_runtime_hashes"]
        .as_array()
        .ok_or("legacy installation has no verified policy hook file identities")?;
    if expected.len() != paths.len()
        || !legacy["codex_hooks"]
            .as_array()
            .is_some_and(|hooks| !hooks.is_empty())
        || !legacy["hooks"]
            .as_array()
            .is_some_and(|hooks| !hooks.is_empty())
    {
        return Err(Error::message(
            "legacy installed policy hooks are not eligible for native replacement",
        ));
    }
    for (index, path) in paths.iter().enumerate() {
        match observations.remember(home, path)? {
            Identity::File { sha256, mode }
                if expected[index].as_str() == Some(sha256.as_str())
                    && (index != 0 || mode & 0o111 != 0) => {}
            _ => {
                return Err(Error::path(
                    "restore the installed legacy policy hook",
                    &home.join(path),
                ))
            }
        }
    }
    if let Some(agents) = legacy["agents"].as_object() {
        for agent in agents.values() {
            let file = Path::new(
                agent["path"]
                    .as_str()
                    .ok_or("invalid legacy agent ownership")?,
            );
            if !file.starts_with(".claude/agents")
                || file.extension().and_then(|ext| ext.to_str()) != Some("md")
            {
                return Err(Error::message("invalid legacy Claude agent path"));
            }
            match observations.remember(home, file)? {
                Identity::File { sha256, .. } if agent["hash"].as_str() == Some(&sha256) => {}
                _ => {
                    return Err(Error::path(
                        "legacy managed Claude agent drifted",
                        &home.join(file),
                    ))
                }
            }
        }
    }
    Ok(())
}

fn adopt_verified_skills(
    scope: &crate::Scope,
    state: &mut crate::State,
    old: Option<&artifact::Previous>,
    lock: &Value,
    prior_commit: Option<&str>,
) -> Result<()> {
    // The JS packages shipped scripts separately from public skill data. Each
    // entry is SHA-256 of git show <commit>:skills/<path> for the pinned
    // v0.3.x and v0.4.0 migrations. A lock entry alone cannot prove ownership.
    let released: Value = serde_json::from_str(include_str!("legacy-skills.json"))?;
    let platform = old.filter(|old| old.launcher == PLATFORM_BIN);
    for (name, _) in crate::skills::DATA {
        let skill = name.split_once('/').expect("public skill path").0;
        if lock["skills"][skill].is_null() {
            continue;
        }
        let file = format!("{SKILL_ROOT}/{name}");
        if state.artifacts.contains_key(&file) {
            continue;
        }
        let live = scope.snapshot(&file)?;
        let Some(bytes) = live.bytes()? else { continue };
        let verified = if let Some(old) = platform {
            old.artifact
                .files
                .get(&Path::new(PUBLIC_DATA).join(name))
                .is_some_and(|content| content.bytes == bytes)
        } else {
            prior_commit
                .is_some_and(|pin| released[pin][*name].as_str() == Some(digest(&bytes).as_str()))
        };
        if verified {
            state.retained_skill_files.insert(file.clone());
            state.artifacts.insert(file, live.fingerprint()?);
        }
    }
    Ok(())
}

fn record_approvals(state: &crate::State) -> Result<Vec<(String, String)>> {
    let mut approvals = Vec::new();
    for trust in &state.trust {
        let value = serde_json::to_value(trust)?;
        let key = value["key"]
            .as_str()
            .ok_or("missing Codex trust identity")?;
        let hash = value["hash"].as_str().ok_or("missing Codex trust hash")?;
        approvals.push((key.to_owned(), hash.to_owned()));
    }
    Ok(approvals)
}

fn bind_archive_data(artifact: &Artifact) -> Result<()> {
    let root = Path::new(PUBLIC_DATA);
    let selected = artifact
        .files
        .iter()
        .filter(|(path, _)| {
            path.strip_prefix(root)
                .ok()
                .and_then(|tail| tail.iter().next())
                .and_then(|name| name.to_str())
                .is_some_and(|name| PUBLIC_SKILLS.contains(&name))
        })
        .count();
    if selected != crate::skills::DATA.len() {
        return Err(Error::message(
            "package and native bootstrap public data inventories differ",
        ));
    }
    for (relative, embedded) in crate::skills::DATA {
        if artifact
            .files
            .get(&root.join(relative))
            .is_none_or(|file| file.bytes != *embedded)
        {
            return Err(Error::message(format!(
                "native executable and package public data differ at {relative}"
            )));
        }
    }
    Ok(())
}

fn convert(
    change: crate::Change,
    home: &Path,
    observations: &mut Observations,
) -> Result<(PathBuf, Output)> {
    let path = PathBuf::from(change.target);
    let now = observations.remember(home, &path)?;
    let checked = match &change.before {
        crate::Snapshot::Missing => Identity::Absent,
        crate::Snapshot::Link { target } => Identity::Link {
            target: target.clone(),
        },
        crate::Snapshot::File { mode, .. } => Identity::File {
            sha256: digest(&change.before.bytes()?.expect("file snapshot has bytes")),
            mode: *mode,
        },
    };
    if now != checked {
        return Err(Error::path(
            "upgrade plan's source snapshot changed",
            &home.join(&path),
        ));
    }
    let next = match &change.after {
        crate::Snapshot::Missing => Output::Absent,
        crate::Snapshot::Link { target } => Output::Link(target.clone()),
        crate::Snapshot::File { mode, .. } => Output::File(
            change.after.bytes()?.expect("file snapshot has bytes"),
            *mode,
        ),
    };
    Ok((path, next))
}

fn update_skill_pins(
    scope: &crate::Scope,
    state: &mut crate::State,
    request: &Request,
    lock: &Value,
    changes: &mut Vec<crate::Change>,
) -> Result<()> {
    let staged = changes
        .iter_mut()
        .find(|change| change.target == crate::SKILL_LOCK);
    let mut next = if let Some(change) = &staged {
        crate::document(&change.after, crate::SKILL_LOCK)?
    } else {
        lock.clone()
    };
    for name in PUBLIC_SKILLS {
        let Some(record) = next["skills"].get_mut(name) else {
            continue;
        };
        if record["source"] != SOURCE
            || record["sourceType"] != "github"
            || record["skillPath"] != format!("skills/{name}/SKILL.md")
        {
            return Err(Error::message(format!(
                "foreign source recorded for public skill {name}"
            )));
        }
        let record = record
            .as_object_mut()
            .ok_or("invalid public skill lock entry")?;
        record.insert("commit".into(), json!(request.public));
        record.insert("ref".into(), json!(request.public));
        record.remove("skillFolderHash");
        if state.skills_lock_added.contains_key(name) {
            state
                .skills_lock_added
                .insert(name.to_owned(), Value::Object(record.clone()));
        }
    }
    if let Some(change) = staged {
        change.after =
            crate::Snapshot::file(&crate::json_bytes(&next)?, change.before.file_mode(0o600));
    } else if &next != lock {
        let before = scope.snapshot(crate::SKILL_LOCK)?;
        let after = crate::Snapshot::file(&crate::json_bytes(&next)?, before.file_mode(0o600));
        changes.push(crate::Change {
            target: crate::SKILL_LOCK.into(),
            before,
            after,
        });
    }
    Ok(())
}

pub(super) fn build(
    host: &Host,
    config_file: &Path,
    request: &Request,
    target: &Artifact,
    manifest: Option<String>,
    bootstrap: &Path,
    search: OsString,
) -> Result<Plan> {
    let home = &host.home;
    let prefix = prefix(home, &request.prefix)?;
    let modules = prefix.join("lib/node_modules");
    let native_root = modules.join(artifact::package_name()?);
    let old_root = modules.join("@onsager/awb");
    if bootstrap.starts_with(home.join(&prefix))
        || bootstrap.starts_with(home.join(SKILL_ROOT))
        || ALIASES
            .iter()
            .any(|name| bootstrap == home.join(".local/bin").join(name))
    {
        return Err(Error::message(
            "run the verified target executable from a separate bootstrap prefix",
        ));
    }
    let executable = digest(&target.binary().bytes);
    if crate::VERSION != target.version.to_string()
        || digest(&journal::read_regular(bootstrap, journal::MAX_FILE)?) != executable
    {
        return Err(Error::message(
            "running bootstrap does not match the target archive and release version",
        ));
    }
    bind_archive_data(target)?;
    path_owners(home, &prefix, &search)?;
    let mut observations = Observations::default();
    observations.bind_file(&request.package, &target.sha256)?;
    observations.bind_file(bootstrap, &executable)?;
    if let (Some(path), Some(expected)) = (&request.manifest, &manifest) {
        observations.bind_file(path, expected)?;
    }
    observe_setup(home, &mut observations)?;
    let scope = crate::Scope {
        home: home.to_owned(),
        workspace: None,
    };
    let before_lock = scope.snapshot(crate::SKILL_LOCK)?;
    let skill_lock = crate::document(&before_lock, crate::SKILL_LOCK)?;
    if skill_lock["version"] != 3 || !skill_lock["skills"].is_object() {
        return Err(Error::message(
            "expected an existing version 3 Native Skills lock",
        ));
    }
    let mut migration = plan_config(&scope, config_file, &mut observations)?;
    check_personal(
        home,
        request,
        &skill_lock,
        &mut observations,
        migration.personal.as_deref(),
    )?;
    let legacy = crate::legacy_state(&scope)?;
    let native = crate::load_state(&scope)?;
    if legacy.is_some() && native.is_some() {
        return Err(Error::message("native and legacy install ownership overlap; reconcile the installation before upgrade"));
    }
    let package_binary = home.join(&native_root).join(PLATFORM_BIN);
    let prior_release = if let Some(state) = &native {
        state.release.as_str()
    } else if let Some((_, prior)) = &legacy {
        verify_legacy(home, prior, &mut observations)?;
        prior["release"]
            .as_str()
            .ok_or("legacy installation has no known applied release")?
    } else {
        return Err(Error::message(
            "operator upgrade requires an existing applied installation",
        ));
    };
    let prior = semver::Version::parse(prior_release)
        .map_err(|_| Error::message("installed AWB has no supported release version"))?;
    if target.version < prior {
        return Err(Error::message(
            "pinned upgrade cannot downgrade the installed AWB release",
        ));
    }
    let mut previous_public = None;
    for name in PUBLIC_SKILLS {
        observations.remember(home, Path::new(SKILL_ROOT).join(name))?;
        let record = &skill_lock["skills"][name];
        if record.is_null() {
            continue;
        }
        if record["source"] != SOURCE
            || record["sourceType"] != "github"
            || record["skillPath"] != format!("skills/{name}/SKILL.md")
        {
            return Err(Error::message(format!(
                "unexpected public Skills ownership for {name}"
            )));
        }
        let pin = lock_pin(record)
            .or(request.previous_public.as_deref())
            .ok_or("supply --previous-public for installed Skills without an immutable commit")?;
        if pin != request.public
            && request
                .previous_public
                .as_deref()
                .is_some_and(|supplied| supplied != pin)
            || previous_public
                .as_deref()
                .is_some_and(|previous| previous != pin)
        {
            return Err(Error::message(
                "installed public skill source pins disagree",
            ));
        }
        previous_public = Some(pin.to_owned());
    }
    observations.remember(home, &native_root)?;
    observations.remember(home, &old_root)?;
    let live_native = installed_files(home, &native_root)?;
    let live_legacy = installed_files(home, &old_root)?;
    if !live_legacy.is_empty() && !live_native.is_empty() {
        return Err(Error::message(
            "native and legacy npm packages both occupy the selected prefix",
        ));
    }
    let package = files_expected(&target.files, PLATFORM_BIN);
    let has_legacy = !live_legacy.is_empty();
    let recorded_npm = if has_legacy {
        &live_legacy
    } else {
        &live_native
    };
    // The archive supplies the runtime even on hosts that never installed
    // npm aliases. Keep both managed names on their existing PATH there.
    let local_only = recorded_npm.is_empty()
        && (native
            .as_ref()
            .is_some_and(|state| state.executable == home.join(crate::BINARY))
            || (legacy.is_some()
                && scope.snapshot(crate::BINARY)? != crate::Snapshot::Missing
                && scope.snapshot(crate::ALIAS)? != crate::Snapshot::Missing));
    let previous = if !recorded_npm.is_empty() && (has_legacy || *recorded_npm != package) {
        let path = request.previous_package.as_deref()
            .ok_or("the installed npm package differs; supply --previous-package with its exact original archive")?;
        let old = artifact::load_previous(path)?;
        if (old.launcher != PLATFORM_BIN) != has_legacy
            || files_expected(&old.artifact.files, old.launcher) != *recorded_npm
        {
            return Err(Error::message(
                "previous archive does not exactly match the selected npm installation",
            ));
        }
        if target.version < old.artifact.version {
            return Err(Error::message(
                "pinned upgrade cannot downgrade the installed npm package",
            ));
        }
        if old
            .artifact
            .source_commit
            .as_ref()
            .is_some_and(|id| previous_public.as_ref() != Some(id))
        {
            return Err(Error::message(
                "previous package has a different public source revision",
            ));
        }
        observations.bind_file(path, &old.artifact.sha256)?;
        Some(old)
    } else {
        None
    };
    if let Some(state) = &native {
        let prior_binary = if previous
            .as_ref()
            .is_some_and(|old| old.launcher == UNIVERSAL_BIN)
        {
            home.join(&old_root).join(artifact::universal_executable()?)
        } else {
            package_binary.clone()
        };
        verify_native(&scope, state, &prior_binary)?;
    }
    let mut outputs = BTreeMap::new();
    for file in live_legacy.keys() {
        outputs.insert(old_root.join(file), Output::Absent);
    }
    for file in live_native
        .keys()
        .filter(|file| !package.contains_key(*file))
    {
        outputs.insert(native_root.join(file), Output::Absent);
    }
    for (file, content) in &target.files {
        if !local_only && live_native.get(file) != package.get(file) {
            outputs.insert(
                native_root.join(file),
                Output::File(content.bytes.clone(), content.mode),
            );
        }
    }
    let alias_target = Path::new("..")
        .join(
            native_root
                .strip_prefix(&prefix)
                .expect("package is inside prefix"),
        )
        .join(PLATFORM_BIN);
    for name in ALIASES {
        let path = prefix.join("bin").join(name);
        match observations.remember(home, &path)? {
            Identity::Absent if recorded_npm.is_empty() => {}
            Identity::Link { .. } if !recorded_npm.is_empty() => {
                let root = if has_legacy { &old_root } else { &native_root };
                let bin = previous.as_ref().map_or(PLATFORM_BIN, |old| old.launcher);
                if !installed_alias_is(home, &path, root, bin)? {
                    return Err(Error::path(
                        "foreign npm launcher retained",
                        &home.join(&path),
                    ));
                }
            }
            _ => {
                return Err(Error::path(
                    "unexpected npm launcher placement",
                    &home.join(&path),
                ))
            }
        }
        if !local_only {
            outputs.insert(path, Output::Link(alias_target.clone()));
        }
    }

    let mut changes = Vec::new();
    let mut state = native.unwrap_or_default();
    let prior_executable = state.executable.clone();
    let legacy_document = legacy.as_ref().map(|(_, document)| document);
    state.schema = 2;
    state.release = target.version.to_string();
    state.executable_hash = executable.clone();
    if let Some(legacy) = legacy_document {
        for file in [crate::BINARY, crate::ALIAS] {
            let before = scope.snapshot(file)?;
            if before != crate::Snapshot::Missing {
                if !crate::owned_legacy_launcher(Some(legacy), file, &before)? {
                    return Err(Error::path(
                        "unowned or edited legacy launcher",
                        &home.join(file),
                    ));
                }
                let after = if !local_only {
                    crate::Snapshot::Missing
                } else if file == crate::BINARY {
                    crate::Snapshot::file(&target.binary().bytes, target.binary().mode)
                } else {
                    crate::Snapshot::Link {
                        target: "awb".into(),
                    }
                };
                if local_only {
                    state
                        .artifacts
                        .insert(file.to_owned(), after.fingerprint()?);
                }
                changes.push(crate::Change {
                    target: file.to_owned(),
                    before,
                    after,
                });
            }
        }
    } else if state.executable == home.join(crate::BINARY) {
        let binary = crate::Snapshot::file(&target.binary().bytes, target.binary().mode);
        state
            .artifacts
            .insert(crate::BINARY.to_owned(), binary.fingerprint()?);
        changes.push(scope.change(crate::BINARY, binary)?);
    }
    if local_only {
        state.executable = home.join(crate::BINARY);
    } else if legacy_document.is_some() || state.executable != home.join(crate::BINARY) {
        state.executable = package_binary;
    }
    adopt_verified_skills(
        &scope,
        &mut state,
        previous.as_ref(),
        &skill_lock,
        previous_public.as_deref(),
    )?;
    crate::skills::install(&scope, &mut state, &mut changes)?;
    crate::profiles::plan_bundle(
        &scope,
        &mut state,
        legacy_document,
        &mut changes,
        &migration.bundle(home)?,
    )?;
    changes.append(&mut migration.changes);
    update_skill_pins(&scope, &mut state, request, &skill_lock, &mut changes)?;
    let antigravity =
        legacy_document.is_some_and(|document| document["antigravity_import"]["selected"] == true);
    crate::skills::plan_instructions(
        &scope,
        &mut state,
        legacy_document,
        antigravity,
        false,
        &mut changes,
    )?;
    let options = crate::Options {
        trust: true,
        ..Default::default()
    };
    let legacy_records = crate::workspace::legacy_inventory(&scope)?;
    if legacy_document.is_none() && !legacy_records.is_empty() {
        return Err(Error::message(
            "legacy Antigravity workspace records remain beside the native installation",
        ));
    }
    observations.legacy_workspace_records = Some(legacy_records);
    let antigravity = crate::workspace::plan_operator(
        &scope,
        &mut state,
        &prior_executable,
        legacy_document.and(observations.legacy_workspace_records.as_ref()),
        &mut changes,
    )?;
    // The original document and its byte snapshot remain the source for archival and rollback.
    let mut reconciled;
    let registration =
        if let Some(document) = legacy_document.filter(|_| !request.legacy_trust.is_empty()) {
            reconciled = document.clone();
            let exact: BTreeMap<_, _> =
                crate::registration::reconcile_legacy_trust(&scope, &mut reconciled)?
                    .into_iter()
                    .collect();
            if exact != request.legacy_trust {
                return Err(Error::message(
                    "legacy Codex trust differs from the enrolled identities",
                ));
            }
            Some(&reconciled)
        } else {
            legacy_document
        };
    crate::registration::plan_install(
        &scope,
        &mut state,
        registration,
        &options,
        true,
        &mut changes,
    )?;
    if let Some((snapshot, _)) = legacy {
        let archived = scope.change(crate::LEGACY_ARCHIVE, snapshot.clone())?;
        if archived.before != crate::Snapshot::Missing {
            return Err(Error::message(
                "legacy ownership archive already exists; reconcile it before upgrade",
            ));
        }
        changes.push(archived);
        changes.push(crate::Change {
            target: crate::LEGACY.into(),
            before: snapshot,
            after: crate::Snapshot::Missing,
        });
    }
    let approvals = if state.executable != prior_executable {
        record_approvals(&state)?
    } else {
        Vec::new()
    };
    let prior_state = scope.snapshot(crate::STATE)?;
    changes.push(crate::Change {
        target: crate::STATE.to_owned(),
        after: crate::Snapshot::file(&crate::json_bytes(&state)?, prior_state.file_mode(0o600)),
        before: prior_state,
    });
    for change in changes {
        let (path, output) = convert(change, home, &mut observations)?;
        if outputs.insert(path.clone(), output).is_some() {
            return Err(Error::path(
                "upgrade has duplicate plans for a managed path",
                &path,
            ));
        }
    }
    for output in outputs.keys().map(|path| home.join(path)) {
        let config_dir = config_file.parent().expect("config file has a parent");
        if crate::migration::custom_config(&scope, config_file)
            && (output.starts_with(config_dir) || config_dir.starts_with(&output))
        {
            return Err(Error::path(
                "AWB_HOME overlaps an upgrade target",
                config_dir,
            ));
        }
        if migration.inputs.iter().any(|input| {
            input.retained_key()
                && (input.path.starts_with(&output) || output.starts_with(&input.path))
        }) {
            return Err(Error::message(
                "configured decision key overlaps an upgrade target",
            ));
        }
    }
    observations.verify(home)?;
    Ok(Plan {
        binding: Binding {
            host: host.clone(),
            prefix,
            prior: prior.to_string(),
            version: target.version.to_string(),
            artifact: target.sha256.clone(),
            package_manifest: digest(&target.files[Path::new("package.json")].bytes),
            previous_artifact: previous.map(|old| old.artifact.sha256),
            public: request.public.clone(),
            previous_public,
            personal: request.personal.clone(),
            manifest,
            rollback_of: None,
            antigravity,
        },
        observations,
        outputs,
        approvals,
        native_root,
        old_root,
        package: if local_only { BTreeMap::new() } else { package },
        local_only,
        executable,
        search,
    })
}

#[cfg(test)]
#[path = "../migration/upgrade_tests.rs"]
mod migration_tests;
