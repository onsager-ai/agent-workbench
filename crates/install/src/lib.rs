//! User-scoped native installation, with a rollback journal for multi-file changes.
mod context;
mod migration;
mod profiles;
mod registration;
pub mod settings;
mod skills;
mod status;
mod upgrade;
mod workspace;

#[cfg(target_os = "linux")]
pub use upgrade::enrolled::{publish as publish_stable, queue as queue_upgrade, release_directory};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};

type Result<T> = std::result::Result<T, String>;
const VERSION: &str = env!("AWB_PACKAGE_VERSION");
const STATE: &str = ".local/state/agent-workbench/rust-install.json";
const LEGACY: &str = ".local/state/agent-workbench/state.json";
const LEGACY_ARCHIVE: &str = ".local/state/agent-workbench/state.pre-native.json";
const JOURNAL: &str = ".local/state/agent-workbench/rust-install.pending.json";
const LOCK: &str = ".local/state/agent-workbench/rust-install.lock";
const SKILL_LOCK: &str = ".agents/.skill-lock.json";
const SHARED: &str = ".agents/AGENTS.md";
const CLAUDE_DOC: &str = ".claude/CLAUDE.md";
const CODEX_DOC: &str = ".codex/AGENTS.md";
const CODEX_OVERRIDE: &str = ".codex/AGENTS.override.md";
const GEMINI_DOC: &str = ".gemini/AGENTS.md";
const CLAUDE: &str = ".claude/settings.json";
const CODEX: &str = ".codex/hooks.json";
const CODEX_TOML: &str = ".codex/config.toml";
const ANTIGRAVITY: &str = "@workspace/.agents/hooks.json";
const LEGACY_ANTIGRAVITY_OWNER: &str = "@workspace/legacy-antigravity-owner";
const LEGACY_ANTIGRAVITY_DIR: &str = ".local/state/agent-workbench/antigravity-workspaces";
const COPILOT: &str = "@workspace/.github/hooks/agent-workbench.json";
const BINARY: &str = if cfg!(windows) {
    ".local/bin/awb.exe"
} else {
    ".local/bin/awb"
};
const LEGACY_AWB: &str = if cfg!(windows) {
    ".local/bin/awb.cmd"
} else {
    BINARY
};
const ALIAS: &str = if cfg!(windows) {
    ".local/bin/agent-workbench.cmd"
} else {
    ".local/bin/agent-workbench"
};
const FILE_LIMIT: u64 = 16 * 1024 * 1024;
const BINARY_LIMIT: u64 = 128 * 1024 * 1024;
const JOURNAL_LIMIT: u64 = 384 * 1024 * 1024;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    schema: u32,
    release: String,
    executable: PathBuf,
    executable_hash: String,
    artifacts: BTreeMap<String, Fingerprint>,
    // Verified public files that predate AWB setup participate in upgrades
    // but retain their original uninstall ownership.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    retained_skill_files: BTreeSet<String>,
    skills_lock_added: BTreeMap<String, Value>,
    #[serde(default)]
    skills_lock_created: bool,
    #[serde(default)]
    created_registrations: BTreeSet<String>,
    instructions: skills::Instructions,
    hooks: Vec<registration::Hook>,
    trust: Vec<registration::Trust>,
    #[serde(default, skip_serializing_if = "context::Ownership::is_empty")]
    context: context::Ownership,
    workspace: Option<PathBuf>,
    antigravity: Option<Value>,
    copilot: Option<Value>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    antigravity_workspaces: BTreeSet<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Snapshot {
    Missing,
    File { data: String, mode: u32 },
    Link { target: PathBuf },
}

impl Snapshot {
    fn file(bytes: &[u8], mode: u32) -> Self {
        let mode = if cfg!(unix) { mode } else { 0 };
        Self::File {
            data: STANDARD.encode(bytes),
            mode,
        }
    }

    fn bytes(&self) -> Result<Option<Vec<u8>>> {
        match self {
            Self::Missing => Ok(None),
            Self::File { data, .. } => STANDARD
                .decode(data)
                .map(Some)
                .map_err(|_| "invalid file data in installation state".into()),
            Self::Link { .. } => Err("expected a regular file".into()),
        }
    }

    fn file_mode(&self, default: u32) -> u32 {
        match self {
            Self::File { mode, .. } => *mode,
            _ => default,
        }
    }

    fn fingerprint(&self) -> Result<Fingerprint> {
        Ok(match self {
            Self::Missing => return Err("expected an installed artifact".into()),
            Self::File { mode, .. } => Fingerprint::File {
                sha256: hash(&self.bytes()?.unwrap()),
                mode: *mode,
            },
            Self::Link { target } => Fingerprint::Link {
                target: target.clone(),
            },
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Fingerprint {
    File { sha256: String, mode: u32 },
    Link { target: PathBuf },
}

impl Fingerprint {
    fn matches(&self, current: &Snapshot) -> bool {
        current.fingerprint().is_ok_and(|hash| *self == hash)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    target: String,
    before: Snapshot,
    after: Snapshot,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    schema: u32,
    workspace: Option<PathBuf>,
    changes: Vec<Change>,
}

#[derive(Clone, Debug)]
struct Scope {
    home: PathBuf,
    workspace: Option<PathBuf>,
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn io_err(path: &Path, error: std::io::Error) -> String {
    format!("{}: {error}", path.display())
}

fn json_bytes(value: &impl Serialize) -> Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    Ok(bytes)
}

fn document(value: &Snapshot, label: &str) -> Result<Value> {
    match value.bytes()? {
        Some(bytes) => registration::checked_json(&bytes, label),
        None => Ok(serde_json::json!({})),
    }
}

fn is_link_target(target: &str) -> bool {
    matches!(target, ALIAS | CODEX_DOC)
}

fn limit(target: &str) -> u64 {
    match target {
        JOURNAL => JOURNAL_LIMIT,
        BINARY => BINARY_LIMIT,
        _ => FILE_LIMIT,
    }
}

fn allowed_target(target: &str) -> bool {
    matches!(
        target,
        STATE
            | LEGACY
            | LEGACY_ARCHIVE
            | SKILL_LOCK
            | SHARED
            | CLAUDE_DOC
            | CODEX_DOC
            | GEMINI_DOC
            | CLAUDE
            | CODEX
            | CODEX_TOML
            | ANTIGRAVITY
            | COPILOT
            | LEGACY_ANTIGRAVITY_OWNER
    ) || [BINARY, LEGACY_AWB, ALIAS].contains(&target)
        || skills::is_public_file(target)
        || profiles::is_target(target)
        || migration::is_target(target)
}

impl Scope {
    fn path(&self, target: &str) -> Result<PathBuf> {
        if let Some(relative) = target.strip_prefix("@workspace/") {
            if !matches!(target, ANTIGRAVITY | COPILOT | LEGACY_ANTIGRAVITY_OWNER) {
                return Err("invalid workspace target".into());
            }
            let root = self
                .workspace
                .as_deref()
                .ok_or("supply the selected --workspace path")?;
            if target == LEGACY_ANTIGRAVITY_OWNER {
                let identity = hash(path_text(root)?.as_bytes());
                let file = format!("{LEGACY_ANTIGRAVITY_DIR}/{identity}.json");
                return checked(&self.home, &file, false);
            }
            return checked(root, relative, false);
        }
        if !allowed_target(target) && ![JOURNAL, LOCK, CODEX_OVERRIDE].contains(&target) {
            return Err(format!("invalid installation target: {target}"));
        }
        checked(&self.home, target, is_link_target(target))
    }

    fn snapshot(&self, target: &str) -> Result<Snapshot> {
        read_snapshot(&self.path(target)?, limit(target))
    }

    fn change(&self, target: &str, after: Snapshot) -> Result<Change> {
        Ok(Change {
            target: target.into(),
            before: self.snapshot(target)?,
            after,
        })
    }
}

fn canonical_dir(path: &Path) -> Result<PathBuf> {
    let full = fs::canonicalize(path).map_err(|e| io_err(path, e))?;
    let metadata = fs::symlink_metadata(&full).map_err(|e| io_err(&full, e))?;
    check_owner(&full, &metadata)?;
    if !metadata.is_dir() {
        return Err(format!("expected a real directory: {}", full.display()));
    }
    Ok(full)
}

fn check_owner(path: &Path, metadata: &fs::Metadata) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: getuid does not take any arguments or access Rust memory.
        if metadata.uid() != unsafe { libc::getuid() } {
            return Err(format!(
                "installation path belongs to another user: {}",
                path.display()
            ));
        }
    }
    #[cfg(not(unix))]
    let _ = (path, metadata);
    Ok(())
}

fn checked(root: &Path, relative: &str, allow_link: bool) -> Result<PathBuf> {
    checked_path(root, relative, allow_link, false)
}

fn checked_path(root: &Path, relative: &str, allow_link: bool, directory: bool) -> Result<PathBuf> {
    if !Path::new(relative)
        .components()
        .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err(format!("invalid relative path: {relative}"));
    }
    if fs::canonicalize(root).map_err(|e| io_err(root, e))? != root {
        return Err(format!("installation root moved: {}", root.display()));
    }
    check_owner(
        root,
        &fs::symlink_metadata(root).map_err(|e| io_err(root, e))?,
    )?;
    let target = root.join(relative);
    let mut path = root.to_path_buf();
    for part in Path::new(relative).components() {
        path.push(part);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(io_err(&path, error)),
        };
        check_owner(&path, &metadata)?;
        if path == target && allow_link && metadata.file_type().is_symlink() {
            continue;
        }
        let valid = if path == target && !directory {
            metadata.is_file()
        } else {
            metadata.is_dir()
        };
        if !valid {
            return Err(format!("unsafe installation path: {}", path.display()));
        }
    }
    Ok(target)
}

fn read_snapshot(path: &Path, max: u64) -> Result<Snapshot> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Snapshot::Missing),
        Err(error) => return Err(io_err(path, error)),
    };
    if meta.file_type().is_symlink() {
        return fs::read_link(path)
            .map(|target| Snapshot::Link { target })
            .map_err(|e| io_err(path, e));
    }
    if !meta.is_file() {
        return Err(format!("expected a regular file: {}", path.display()));
    }
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o777
    };
    #[cfg(not(unix))]
    let mode = 0;
    Ok(Snapshot::file(&read_bounded(path, max)?, mode))
}

fn read_bounded(path: &Path, max: u64) -> Result<Vec<u8>> {
    let file = File::open(path).map_err(|e| io_err(path, e))?;
    if file.metadata().map_err(|e| io_err(path, e))?.len() > max {
        return Err(format!(
            "file exceeds installer size limit: {}",
            path.display()
        ));
    }
    let mut bytes = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| io_err(path, e))?;
    if bytes.len() as u64 > max {
        return Err(format!(
            "file exceeds installer size limit: {}",
            path.display()
        ));
    }
    Ok(bytes)
}

fn sync_dir(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(|e| io_err(path, e))?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn ensure_dir(dir: &Path) -> Result<()> {
    if !dir.exists() {
        let parent = dir.parent().ok_or("installer directory has no parent")?;
        ensure_dir(parent)?;
        match fs::create_dir(dir) {
            Ok(()) => sync_dir(parent)?,
            Err(error) if error.kind() == ErrorKind::AlreadyExists && dir.is_dir() => {}
            Err(error) => return Err(io_err(dir, error)),
        }
    }
    Ok(())
}

fn acquire_lock(scope: &Scope) -> Result<File> {
    let path = scope.path(LOCK)?;
    ensure_dir(path.parent().unwrap())?;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&path).map_err(|e| io_err(&path, e))?;
    file.try_lock()
        .map_err(|e| format!("could not lock {}: {e}", path.display()))?;
    Ok(file)
}

fn publish(path: &Path, state: &Snapshot) -> Result<()> {
    publish_file(path, state, false)
}

fn publish_file(path: &Path, state: &Snapshot, create: bool) -> Result<()> {
    let parent = path.parent().ok_or("installer file has no parent")?;
    match state {
        Snapshot::Missing => match fs::remove_file(path) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(io_err(path, e)),
        },
        Snapshot::File { mode, .. } => {
            #[cfg(unix)]
            if (path.ends_with(migration::CONFIG) || path.ends_with(migration::KEY))
                && !parent.exists()
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .mode(0o700)
                    .create(parent)
                    .map_err(|e| io_err(parent, e))?;
                sync_dir(parent.parent().unwrap())?;
            }
            ensure_dir(parent)?;
            let mut temp =
                tempfile::NamedTempFile::new_in(parent).map_err(|e| io_err(parent, e))?;
            temp.write_all(&state.bytes()?.unwrap())
                .map_err(|e| io_err(path, e))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                temp.as_file()
                    .set_permissions(fs::Permissions::from_mode(*mode))
                    .map_err(|e| io_err(path, e))?;
            }
            #[cfg(not(unix))]
            let _ = mode;
            temp.as_file().sync_all().map_err(|e| io_err(path, e))?;
            if create {
                temp.persist_noclobber(path)
                    .map_err(|e| io_err(path, e.error))?;
            } else {
                temp.persist(path).map_err(|e| io_err(path, e.error))?;
            }
        }
        Snapshot::Link { target } => {
            #[cfg(unix)]
            {
                ensure_dir(parent)?;
                let staging = tempfile::tempdir_in(parent).map_err(|e| io_err(parent, e))?;
                let file = staging.path().join("link");
                std::os::unix::fs::symlink(target, &file).map_err(|e| io_err(path, e))?;
                fs::rename(file, path).map_err(|e| io_err(path, e))?;
            }
            #[cfg(not(unix))]
            {
                let _ = target;
                return Err("cannot publish managed symbolic links on this platform".into());
            }
        }
    }
    sync_dir(parent)
}

fn validate_journal(scope: &Scope, journal: &Journal) -> Result<()> {
    if journal.schema != 1 || journal.changes.is_empty() {
        return Err("invalid installation journal schema or empty transaction".into());
    }
    if let Some(workspace) = &journal.workspace {
        if scope.workspace.as_ref() != Some(workspace) {
            return Err(format!(
                "recovery requires --workspace {}",
                workspace.display()
            ));
        }
    }
    let mut seen = BTreeSet::new();
    for change in &journal.changes {
        if !allowed_target(&change.target)
            || !seen.insert(&change.target)
            || change.target.starts_with("@workspace/") && journal.workspace.is_none()
        {
            return Err(format!(
                "invalid or duplicate installation journal target: {}",
                change.target
            ));
        }
        scope.path(&change.target)?;
        if migration::is_target(&change.target) && !migration::valid_change(change) {
            return Err(format!(
                "invalid configuration migration snapshot: {}",
                change.target
            ));
        }
        for snapshot in [&change.before, &change.after] {
            match snapshot {
                Snapshot::Missing => {}
                Snapshot::File { mode, .. } if *mode <= 0o777 => {
                    if snapshot.bytes()?.unwrap().len() as u64 > limit(&change.target) {
                        return Err(format!("snapshot too large: {}", change.target));
                    }
                }
                Snapshot::Link { target }
                    if (change.target == CODEX_DOC
                        && target == Path::new("../.agents/AGENTS.md"))
                        || (change.target == ALIAS && target == Path::new("awb")) => {}
                _ => return Err(format!("unsafe journal snapshot: {}", change.target)),
            }
        }
    }
    Ok(())
}

fn recover(scope: &Scope) -> Result<bool> {
    let path = scope.path(JOURNAL)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match fs::symlink_metadata(&path) {
            Ok(info) if info.mode() & 0o7777 != 0o600 => {
                return Err("pending installation journal must have mode 0600".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(io_err(&path, error)),
        }
    }
    let Some(bytes) = scope.snapshot(JOURNAL)?.bytes()? else {
        return Ok(false);
    };
    let journal: Journal = serde_json::from_slice(&bytes)
        .map_err(|_| "invalid pending installation journal".to_owned())?;
    validate_journal(scope, &journal)?;
    for change in &journal.changes {
        let now = scope.snapshot(&change.target)?;
        if now != change.before && now != change.after {
            return Err(format!(
                "recovery conflict at {}; current file kept",
                scope.path(&change.target)?.display()
            ));
        }
    }
    for change in journal.changes.iter().rev() {
        let now = scope.snapshot(&change.target)?;
        if now == change.before {
            continue;
        }
        if now != change.after {
            return Err(format!(
                "file changed during recovery: {}",
                scope.path(&change.target)?.display()
            ));
        }
        publish(&scope.path(&change.target)?, &change.before)?;
    }
    publish(&path, &Snapshot::Missing)?;
    Ok(true)
}

fn transact(scope: &Scope, changes: Vec<Change>) -> Result<()> {
    transact_install(scope, changes, None)
}

fn transact_install(
    scope: &Scope,
    mut changes: Vec<Change>,
    migration: Option<&migration::Plan>,
) -> Result<()> {
    if let Some(migration) = migration {
        migration.verify(scope, false)?;
    }
    changes.retain(|change| change.before != change.after);
    if changes.is_empty() {
        return Ok(());
    }
    let workspace = changes
        .iter()
        .any(|change| change.target.starts_with("@workspace/"))
        .then(|| scope.workspace.clone())
        .flatten();
    let journal = Journal {
        schema: 1,
        workspace,
        changes,
    };
    validate_journal(scope, &journal)?;
    for change in &journal.changes {
        if scope.snapshot(&change.target)? != change.before {
            return Err(format!(
                "file changed during setup: {}",
                scope.path(&change.target)?.display()
            ));
        }
    }
    let path = scope.path(JOURNAL)?;
    if scope.snapshot(JOURNAL)? != Snapshot::Missing {
        return Err("an interrupted installation requires recovery".into());
    }
    let pending = serde_json::to_vec(&journal).map_err(|e| e.to_string())?;
    if pending.len() as u64 > JOURNAL_LIMIT {
        return Err("installation journal exceeds size limit".into());
    }
    publish_file(&path, &Snapshot::file(&pending, 0o600), true)?;

    let apply = || {
        for change in &journal.changes {
            if scope.snapshot(&change.target)? != change.before {
                return Err(format!(
                    "file changed during setup: {}",
                    scope.path(&change.target)?.display()
                ));
            }
            let create = migration::is_target(&change.target) && change.before == Snapshot::Missing;
            publish_file(&scope.path(&change.target)?, &change.after, create)?;
        }
        for change in &journal.changes {
            if scope.snapshot(&change.target)? != change.after {
                return Err(format!(
                    "could not verify published file: {}",
                    scope.path(&change.target)?.display()
                ));
            }
        }
        if let Some(migration) = migration {
            migration.verify(scope, true)?;
        }
        Ok(())
    };
    if let Err(error) = apply() {
        return match recover(scope) {
            Ok(_) => Err(error),
            Err(recovery) => Err(format!("{error}; rollback pending: {recovery}")),
        };
    }
    publish(&path, &Snapshot::Missing)
}

fn load_state(scope: &Scope) -> Result<Option<State>> {
    let Some(bytes) = scope.snapshot(STATE)?.bytes()? else {
        return Ok(None);
    };
    let state: State = serde_json::from_slice(&bytes).map_err(|_| {
        "invalid or pre-release Rust install state; preserve it for operator recovery".to_owned()
    })?;
    if state.schema != 2
        || state.release.is_empty()
        || !state.executable.is_absolute()
        || !is_digest(&state.executable_hash)
        || state.artifacts.keys().any(|key| {
            ![BINARY, ALIAS].contains(&key.as_str())
                && !skills::is_public_file(key)
                && !profiles::is_target(key)
        })
        || state.workspace.is_some() != (state.antigravity.is_some() || state.copilot.is_some())
        || state
            .created_registrations
            .iter()
            .any(|path| !matches!(path.as_str(), CLAUDE | CODEX | CODEX_TOML | ANTIGRAVITY))
    {
        return Err("invalid install ownership state".into());
    }
    skills::validate_state(&state)?;
    state.context.validate()?;
    registration::validate_state(scope, &state)?;
    Ok(Some(state))
}

fn is_digest(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn legacy_state(scope: &Scope) -> Result<Option<(Snapshot, Value)>> {
    let snapshot = scope.snapshot(LEGACY)?;
    if snapshot == Snapshot::Missing {
        return Ok(None);
    }
    let value = document(&snapshot, LEGACY)?;
    let text = value["block_text"]
        .as_str()
        .ok_or("invalid legacy instruction ownership")?;
    if value["schema"] != 2
        || value["target"] != "../.agents/AGENTS.md"
        || value["block_hash"] != hash(text.as_bytes())
        || !value["hooks"].is_array()
    {
        return Err("invalid legacy v0.4.0 ownership state; restore it before migration".into());
    }
    Ok(Some((snapshot, value)))
}

fn path_text(path: &Path) -> Result<String> {
    let text = path.to_str().ok_or("installation paths must be Unicode")?;
    #[cfg(windows)]
    {
        if let Some(text) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(format!("\\\\{text}"));
        }
        if let Some(text) = text.strip_prefix(r"\\?\") {
            return Ok(text.to_owned());
        }
    }
    Ok(text.to_owned())
}

#[derive(Default)]
struct Options {
    home: Option<PathBuf>,
    workspace: Option<PathBuf>,
    antigravity: bool,
    copilot: bool,
    trust: bool,
    json: bool,
    verbose: bool,
    recover: bool,
}

fn options(args: &[String]) -> Result<Options> {
    let mut options = Options::default();
    let mut iter = args.iter();
    while let Some(word) = iter.next() {
        let (flag, value) = word
            .split_once('=')
            .map_or((word.as_str(), None), |(a, b)| (a, Some(b)));
        match flag {
            "--home" | "--workspace" => {
                let path = value.or_else(|| iter.next().map(String::as_str)).filter(|x| !x.is_empty()).ok_or_else(|| format!("{flag} requires a path"))?;
                let slot = if flag == "--home" { &mut options.home } else { &mut options.workspace };
                if slot.replace(PathBuf::from(path)).is_some() {
                    return Err(format!("{flag} can be supplied once"));
                }
            }
            "--skills-cmd" => return Err("native public skills come from the verified release; --skills-cmd is a legacy option".into()),
            "--antigravity" if value.is_none() => options.antigravity = true,
            "--copilot" if value.is_none() => options.copilot = true,
            "--json" if value.is_none() => options.json = true,
            "--verbose" if value.is_none() => options.verbose = true,
            "--recover" if value.is_none() => options.recover = true,
            _ => return Err(format!("unrecognized installer option: {word}")),
        }
    }
    Ok(options)
}

fn default_home() -> Result<PathBuf> {
    env::home_dir()
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "home is unavailable; supply --home".into())
}

const NATIVE_UPGRADE: &str = ".local/state/agent-workbench/upgrade/native-pending.json";
const LEGACY_UPGRADE: &str = ".local/state/agent-workbench/upgrade/pending.json";

fn pending_upgrade(scope: &Scope) -> Result<bool> {
    for name in [NATIVE_UPGRADE, LEGACY_UPGRADE] {
        let path = checked(&scope.home, name, false)?;
        match File::open(&path) {
            Ok(_) => return Ok(true),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(io_err(&path, error)),
        }
    }
    Ok(false)
}

const NPM_ENTRY: &str = "bin/native.mjs";

struct NativePackage {
    root: PathBuf,
    executable: PathBuf,
    version: String,
}

fn bundled_executable_name() -> Option<String> {
    let platform = match env::consts::OS {
        "linux" => "linux",
        "macos" => "darwin",
        "windows" => "win32",
        _ => return None,
    };
    let arch = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };
    let extension = env::consts::EXE_SUFFIX;
    Some(format!("awb-{platform}-{arch}{extension}"))
}

fn native_package(path: &Path) -> Option<NativePackage> {
    let file = path.file_name()?.to_str()?;
    let parent = path.parent()?;
    let (bin, universal) = if file == "native.mjs" {
        (parent, true)
    } else if file == executable_name() {
        (parent, false)
    } else if file == bundled_executable_name()?.as_str() && parent.ends_with("native") {
        (parent.parent()?, true)
    } else {
        return None;
    };
    if !bin.ends_with("bin") {
        return None;
    }
    let root = bin.parent()?;
    let manifest_path = root.join("package.json");
    if !fs::symlink_metadata(&manifest_path).ok()?.is_file() {
        return None;
    }
    let bytes = read_bounded(&manifest_path, FILE_LIMIT).ok()?;
    let manifest = registration::checked_json(&bytes, "package.json").ok()?;
    let name = manifest["name"].as_str()?;
    let (entry, executable) = if universal {
        if name != "@onsager/awb" || !fs::symlink_metadata(root.join(NPM_ENTRY)).ok()?.is_file() {
            return None;
        }
        let executable = bin.join("native").join(bundled_executable_name()?);
        if fs::canonicalize(&executable).ok()? != executable
            || (file != "native.mjs" && path != executable)
        {
            return None;
        }
        (NPM_ENTRY.to_owned(), executable)
    } else {
        if !matches!(
            name,
            "@onsager/awb-linux-x64"
                | "@onsager/awb-linux-arm64"
                | "@onsager/awb-darwin-arm64"
                | "@onsager/awb-darwin-x64"
                | "@onsager/awb-win32-x64"
        ) {
            return None;
        }
        (format!("bin/{file}"), path.to_path_buf())
    };
    if manifest["bin"]["awb"] != entry || manifest["bin"]["agent-workbench"] != entry {
        return None;
    }
    let version = manifest["version"].as_str()?;
    semver::Version::parse(version).ok()?;
    Some(NativePackage {
        root: root.to_path_buf(),
        executable,
        version: version.to_owned(),
    })
}

fn executable_name() -> &'static str {
    if cfg!(windows) {
        "awb.exe"
    } else {
        "awb"
    }
}

fn ephemeral(path: &Path) -> bool {
    path.components().any(|part| part.as_os_str() == "_npx")
}

impl NativePackage {
    fn is_global(&self) -> bool {
        if ephemeral(&self.root) {
            return false;
        }
        let Some(scope) = self.root.parent().filter(|path| path.ends_with("@onsager")) else {
            return false;
        };
        let Some(modules) = scope.parent() else {
            return false;
        };
        // Unix npm puts global packages in <prefix>/lib/node_modules.
        #[cfg(not(windows))]
        return modules.ends_with("lib/node_modules");
        // Windows shares the node_modules layout with projects. Global npm
        // writes the command shims in the prefix itself, beside node_modules.
        #[cfg(windows)]
        {
            modules.ends_with("node_modules")
                && modules.parent().is_some_and(|prefix| {
                    [
                        "awb.cmd",
                        "agent-workbench.cmd",
                        "awb.ps1",
                        "agent-workbench.ps1",
                    ]
                    .into_iter()
                    .any(|name| {
                        shim_package(&prefix.join(name))
                            .is_some_and(|package| package.executable == self.executable)
                    })
                })
        }
    }
}

fn is_executable(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    metadata.is_file()
}

fn alias_paths(name: &str) -> Vec<PathBuf> {
    alias_paths_for_shell(name, false)
}

fn alias_paths_for_shell(name: &str, powershell: bool) -> Vec<PathBuf> {
    let Some(path) = env::var_os("PATH") else {
        return Vec::new();
    };
    let extensions = if cfg!(windows) {
        let pathext = env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        let mut extensions: Vec<_> = pathext
            .split(';')
            .map(str::to_ascii_lowercase)
            .filter(|ext| matches!(ext.as_str(), ".com" | ".exe" | ".bat" | ".cmd"))
            .collect();
        if powershell {
            extensions.insert(0, ".ps1".into());
        }
        extensions
    } else {
        vec![String::new()]
    };
    env::split_paths(&path)
        .flat_map(|directory| {
            extensions
                .iter()
                .map(move |ext| directory.join(format!("{name}{ext}")))
        })
        .filter(|path| fs::metadata(path).is_ok_and(|metadata| is_executable(&metadata)))
        .collect()
}

#[cfg(windows)]
fn npm_cmd_target(shim: &str) -> Option<&str> {
    const HEAD: &str = "@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n";
    const DISPATCH: &str = "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ";
    const PATHEXT: &str = "PATHEXT=%PATHEXT:;.JS;=;%";
    const NODE: &str = concat!(
        "\n",
        r#"IF EXIST "%dp0%\node.exe" ("#,
        "\n",
        r#"  SET "_prog=%dp0%\node.exe""#,
        "\n) ELSE (\n",
        r#"  SET "_prog=node""#,
        "\n"
    );
    let body = shim.strip_prefix(HEAD)?;
    let marker = r#""%dp0%\"#;
    let (_, target) = body.rsplit_once(marker)?;
    let target = target.split_once('"')?.0;
    let invocation = format!(r#""%_prog%"  {marker}{target}" %*"#);
    let current = format!("{NODE})\n\n{DISPATCH}set {PATHEXT} & {invocation}");
    let previous = format!("{NODE}  SET {PATHEXT}\n)\n\n{DISPATCH}{invocation}");
    let valid = if target.ends_with(r"\bin\native.mjs") {
        body == current || body == previous
    } else {
        body == format!(r#"{marker}{target}"   %*"#)
            || body == format!(r#"{DISPATCH}{marker}{target}" %*"#)
    };
    valid.then_some(target)
}

#[cfg(windows)]
fn npm_powershell_target(shim: &str) -> Option<&str> {
    const HEAD: &str = concat!(
        "#!/usr/bin/env pwsh\n",
        "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n\n",
        "$exe=\"\"\nif ($PSVersionTable.PSVersion -lt \"6.0\" -or $IsWindows) {\n",
        "  # Fix case when both the Windows and Linux builds of Node\n",
        "  # are installed in the same directory\n  $exe=\".exe\"\n}\n"
    );
    let body = shim.strip_prefix(HEAD)?;
    let (_, target) = body.rsplit_once(r#""$basedir/"#)?;
    let target = target.split_once('"')?.0;
    let valid = if target.ends_with("/bin/native.mjs") {
        let branch = |node: &str| {
            format!(
            "  # Support pipeline input\n  if ($MyInvocation.ExpectingInput) {{\n    $input | & {node}  \"$basedir/{target}\" $args\n  }} else {{\n    & {node}  \"$basedir/{target}\" $args\n  }}\n  $ret=$LASTEXITCODE\n"
        )
        };
        let local = r#""$basedir/node$exe""#;
        let search = r#""node$exe""#;
        body == format!(
            "$ret=0\nif (Test-Path {local}) {{\n{}}} else {{\n{}}}\nexit $ret",
            branch(local),
            branch(search)
        )
    } else {
        body == format!(
            "# Support pipeline input\nif ($MyInvocation.ExpectingInput) {{\n  $input | & \"$basedir/{target}\"   $args\n}} else {{\n  & \"$basedir/{target}\"   $args\n}}\nexit $LASTEXITCODE"
        )
    };
    valid.then_some(target)
}

#[cfg(windows)]
fn shim_package(path: &Path) -> Option<NativePackage> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(extension.as_str(), "cmd" | "ps1") || !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let shim = String::from_utf8(read_bounded(path, 8_192).ok()?).ok()?;
    let shim = shim.replace("\r\n", "\n");
    let target = match extension.as_str() {
        "cmd" => npm_cmd_target(shim.trim_end())?,
        "ps1" => npm_powershell_target(shim.trim_end())?,
        _ => return None,
    };
    if target
        .chars()
        .any(|ch| matches!(ch, '"' | '%' | '!' | '^' | ':' | '$' | '\u{60}') || ch.is_control())
    {
        return None;
    }
    let parent = path.parent()?;
    let target = Path::new(target);
    let (modules, target) = if parent.ends_with("node_modules/.bin") {
        (
            parent.parent()?.to_path_buf(),
            target.strip_prefix("..").ok()?,
        )
    } else {
        (
            parent.join("node_modules"),
            target.strip_prefix("node_modules").ok()?,
        )
    };
    if !target.starts_with("@onsager")
        || !target
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return None;
    }
    native_package(&fs::canonicalize(modules.join(target)).ok()?)
}

fn command_target(path: &Path) -> Option<(PathBuf, Option<NativePackage>)> {
    let resolved = fs::canonicalize(path).ok()?;
    #[cfg(windows)]
    let package = shim_package(&resolved).or_else(|| native_package(&resolved));
    #[cfg(not(windows))]
    let package = native_package(&resolved);
    Some((resolved, package))
}

fn resolves_to(path: &Path, executable: &Path) -> bool {
    command_target(path).is_some_and(|(target, package)| {
        package.map_or(target, |package| package.executable) == executable
    })
}

fn temporary_command(path: &Path, target: &Path, package: Option<&NativePackage>) -> bool {
    ephemeral(path) || ephemeral(target) || package.is_some_and(|package| !package.is_global())
}

fn owned_legacy_launcher(legacy: Option<&Value>, rel: &str, before: &Snapshot) -> Result<bool> {
    let Some(legacy) = legacy else {
        return Ok(false);
    };
    let key = if rel == ALIAS {
        "launcher_hash"
    } else {
        "awb_launcher_hash"
    };
    let Some(expected) = legacy[key].as_str().filter(|value| is_digest(value)) else {
        return Ok(false);
    };
    Ok(before
        .bytes()?
        .is_some_and(|bytes| hash(&bytes) == expected))
}

fn runtime_plan(
    scope: &Scope,
    invoked: &Path,
    state: &mut State,
    legacy: Option<&Value>,
    changes: &mut Vec<Change>,
    inspect_path: bool,
) -> Result<()> {
    let binary = scope.home.join(BINARY);
    let bytes = read_bounded(invoked, BINARY_LIMIT)?;
    let digest = hash(&bytes);
    let mut package_binary = None;
    let aliases = [("awb", LEGACY_AWB), ("agent-workbench", ALIAS)];
    if inspect_path {
        let shells: &[bool] = if cfg!(windows) {
            &[false, true]
        } else {
            &[false]
        };
        for (name, rel) in aliases {
            for &powershell in shells {
                let local = scope.home.join(rel);
                for path in alias_paths_for_shell(name, powershell) {
                    let (target, package) =
                        command_target(&path).unwrap_or_else(|| (path.clone(), None));
                    if temporary_command(&path, &target, package.as_ref()) {
                        continue;
                    }
                    if target == local || target == binary {
                        break;
                    }
                    let Some(package) = package else {
                        return Err(format!(
                            "another command owns {name} on PATH at {}; resolve the alias before setup",
                            path.display()
                        ));
                    };
                    if package.version != VERSION {
                        return Err(format!(
                            "AWB {} owns {name} on PATH at {}; this invocation is {VERSION}",
                            package.version,
                            path.display()
                        ));
                    }
                    let candidate = package.executable;
                    if package_binary
                        .as_ref()
                        .is_some_and(|prior| prior != &candidate)
                        || !fs::metadata(&candidate).is_ok_and(|metadata| is_executable(&metadata))
                        || (candidate != invoked
                            && hash(&read_bounded(&candidate, BINARY_LIMIT)?) != digest)
                    {
                        return Err(format!("different or unusable AWB build owns {name} on PATH at {}; reconcile the npm installation first", path.display()));
                    }
                    package_binary = Some(candidate);
                    break;
                }
            }
        }
    }
    if state.schema != 0 {
        if state.executable_hash != digest || state.release != VERSION {
            return Err(format!("installed runtime differs from this invocation (installed {}, available {VERSION}); use the pinned operator upgrade path", state.release));
        }
        if state.executable == binary {
            package_binary = None;
        } else {
            ensure_runtime(scope, state)?;
            if package_binary
                .as_ref()
                .is_some_and(|path| *path != state.executable)
            {
                return Err(format!(
                    "PATH selects a different AWB installation from {}; reconcile the npm installations first",
                    state.executable.display()
                ));
            }
            package_binary = Some(state.executable.clone());
        }
    } else if package_binary.is_none()
        && native_package(invoked)
            .is_some_and(|package| package.version == VERSION && package.is_global())
    {
        package_binary = Some(invoked.to_path_buf());
    }
    let executable = package_binary.clone().unwrap_or_else(|| binary.clone());
    if package_binary.is_some()
        && !fs::symlink_metadata(&executable).is_ok_and(|metadata| is_executable(&metadata))
    {
        return Err(format!(
            "npm AWB executable is not a regular executable file: {}",
            executable.display()
        ));
    }

    let before = scope.snapshot(BINARY)?;
    let owned = state
        .artifacts
        .get(BINARY)
        .is_some_and(|record| record.matches(&before));
    let managed = owned_legacy_launcher(legacy, BINARY, &before)?;
    if before != Snapshot::Missing && !owned && !managed {
        return Err(format!(
            "unowned or edited executable at {}; left in place",
            binary.display()
        ));
    }
    if package_binary.is_some() {
        if before != Snapshot::Missing {
            changes.push(Change {
                target: BINARY.into(),
                before,
                after: Snapshot::Missing,
            });
        }
        state.artifacts.remove(BINARY);
    } else {
        let after = Snapshot::file(&bytes, 0o755);
        state.artifacts.insert(BINARY.into(), after.fingerprint()?);
        changes.push(Change {
            target: BINARY.into(),
            before,
            after,
        });
    }

    let before = scope.snapshot(ALIAS)?;
    if before != Snapshot::Missing
        && !state
            .artifacts
            .get(ALIAS)
            .is_some_and(|record| record.matches(&before))
        && !owned_legacy_launcher(legacy, ALIAS, &before)?
    {
        return Err(format!(
            "unowned or edited launcher at {}; left in place",
            scope.home.join(ALIAS).display()
        ));
    }
    let after = if package_binary.is_some() {
        state.artifacts.remove(ALIAS);
        Snapshot::Missing
    } else {
        if cfg!(windows) {
            Snapshot::file(
                b"@echo off\r\nsetlocal DisableDelayedExpansion\r\n\"%~dp0awb.exe\" %*\r\n",
                0o700,
            )
        } else {
            Snapshot::Link {
                target: "awb".into(),
            }
        }
    };
    if after != Snapshot::Missing {
        state.artifacts.insert(ALIAS.into(), after.fingerprint()?);
    }
    changes.push(Change {
        target: ALIAS.into(),
        before,
        after,
    });
    if cfg!(windows) {
        let before = scope.snapshot(LEGACY_AWB)?;
        if before != Snapshot::Missing {
            if !owned_legacy_launcher(legacy, LEGACY_AWB, &before)? {
                return Err(
                    "unowned awb.cmd would shadow the native command; resolve its ownership first"
                        .into(),
                );
            }
            changes.push(Change {
                target: LEGACY_AWB.into(),
                before,
                after: Snapshot::Missing,
            });
        }
    }
    state.schema = 2;
    state.release = VERSION.into();
    state.executable = executable;
    state.executable_hash = digest;
    Ok(())
}

fn ensure_runtime(scope: &Scope, state: &State) -> Result<()> {
    if state.executable != scope.home.join(BINARY)
        && !native_package(&state.executable).is_some_and(|package| {
            package.version == state.release && package.executable == state.executable
        })
    {
        return Err(
            "registered executable is outside the managed home and lacks matching package metadata"
                .into(),
        );
    }
    let metadata =
        fs::symlink_metadata(&state.executable).map_err(|e| io_err(&state.executable, e))?;
    if !metadata.is_file() || ephemeral(&state.executable) {
        return Err("registered executable is missing, not a regular file, or temporary".into());
    }
    if !is_executable(&metadata) {
        return Err("registered executable is not executable".into());
    }
    let bytes = read_bounded(&state.executable, BINARY_LIMIT)?;
    if hash(&bytes) != state.executable_hash {
        return Err("registered executable differs from recorded release bytes".into());
    }
    Ok(())
}

fn install_state(
    scope: &Scope,
    config_file: &Path,
    invoked: &Path,
    prior: Option<State>,
    options: &Options,
    inspect_path: bool,
) -> Result<()> {
    let legacy = legacy_state(scope)?;
    if legacy.is_some() && prior.is_some() {
        return Err(
            "both legacy and native install states exist; reconcile the ownership records".into(),
        );
    }
    let mut changes = Vec::new();
    let mut migration = migration::plan(scope, config_file)?;
    let mut state = prior.unwrap_or_default();
    let legacy_doc = legacy.as_ref().map(|(_, state)| state);
    if options.workspace.is_none() && state.workspace.is_some() {
        registration::verify(scope, &state)?;
    } else if !state.antigravity_workspaces.is_empty() {
        workspace::verify(scope, &state)?;
    }
    let prior_executable = state.executable.clone();
    runtime_plan(
        scope,
        invoked,
        &mut state,
        legacy_doc,
        &mut changes,
        inspect_path,
    )?;
    if !state.antigravity_workspaces.is_empty() && state.executable != prior_executable {
        return Err(
            "changing the executable for migrated Antigravity workspaces requires awb upgrade"
                .into(),
        );
    }
    skills::install(scope, &mut state, &mut changes)?;
    profiles::plan_bundle(
        scope,
        &mut state,
        legacy_doc,
        &mut changes,
        &migration.bundle(&scope.home)?,
    )?;
    let agy = options.antigravity
        || legacy_doc.is_some_and(|value| value["antigravity_import"]["selected"] == true);
    skills::plan_instructions(scope, &mut state, legacy_doc, agy, false, &mut changes)?;
    registration::plan_install(scope, &mut state, legacy_doc, options, false, &mut changes)?;
    if let Some((snapshot, _)) = legacy {
        let archived = scope.change(LEGACY_ARCHIVE, snapshot.clone())?;
        if archived.before != Snapshot::Missing {
            return Err(
                "legacy state archive already exists; preserve it and reconcile the records".into(),
            );
        }
        changes.push(archived);
        changes.push(Change {
            target: LEGACY.into(),
            before: snapshot,
            after: Snapshot::Missing,
        });
    }
    changes.append(&mut migration.changes);
    changes.push(scope.change(STATE, Snapshot::file(&json_bytes(&state)?, 0o600))?);
    if migration::custom_config(scope, config_file) {
        let config_dir = config_file.parent().expect("config file has a parent");
        for change in changes
            .iter()
            .filter(|change| change.before != change.after)
        {
            let path = scope.path(&change.target)?;
            if path.starts_with(config_dir) || config_dir.starts_with(&path) {
                return Err(format!(
                    "AWB_HOME overlaps an installation target: {}",
                    config_dir.display()
                ));
            }
        }
    }
    transact_install(scope, changes, Some(&migration))?;
    status::verify(scope, &state)?;
    let config_path = if migration::custom_config(scope, config_file) {
        config_file
    } else {
        Path::new(migration::CONFIG)
    };
    if migration.imported == 1 {
        println!(
            "Migrated 1 legacy configuration file into {}",
            config_path.display()
        );
    } else if migration.imported > 1 {
        println!(
            "Migrated {} legacy configuration files into {}",
            migration.imported,
            config_path.display()
        );
    }
    Ok(())
}

fn uninstall_state(scope: &Scope, mut state: State, options: &Options) -> Result<Vec<String>> {
    let mut changes = Vec::new();
    if options.workspace.is_some() {
        registration::plan(
            scope,
            &mut state,
            None,
            options,
            "workspace-uninstall",
            &mut changes,
        )?;
        changes.push(scope.change(STATE, Snapshot::file(&json_bytes(&state)?, 0o600))?);
        transact(scope, changes)?;
        return Ok(Vec::new());
    }
    registration::plan(scope, &mut state, None, options, "uninstall", &mut changes)?;
    skills::plan_instructions(scope, &mut state, None, false, true, &mut changes)?;
    skills::uninstall(scope, &state, &mut changes)?;
    let mut retained = Vec::new();
    for (target, owned) in &state.artifacts {
        if state.retained_skill_files.contains(target) {
            continue;
        }
        let before = scope.snapshot(target)?;
        if owned.matches(&before) {
            changes.push(Change {
                target: target.clone(),
                before,
                after: Snapshot::Missing,
            });
        } else if before != Snapshot::Missing {
            retained.push(scope.path(target)?.display().to_string());
        }
    }
    changes.push(scope.change(STATE, Snapshot::Missing)?);
    transact(scope, changes)?;
    Ok(retained)
}

fn check_harness_homes(scope: &Scope) -> Result<()> {
    let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let actual_home = env::var_os(home_var).and_then(|home| fs::canonicalize(home).ok());
    if actual_home.as_deref() != Some(scope.home.as_path()) {
        return Ok(()); // An explicitly selected alternative home uses its own config.
    }
    for (key, expected) in [("CLAUDE_CONFIG_DIR", ".claude"), ("CODEX_HOME", ".codex")] {
        let Some(configured) = env::var_os(key)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
        else {
            continue;
        };
        let expected = scope.home.join(expected);
        if configured != expected && fs::canonicalize(&configured).ok().as_ref() != Some(&expected)
        {
            return Err(format!("{key} selects {} outside the managed harness scope; restore the default client home before setup", configured.display()));
        }
    }
    Ok(())
}

fn run_inner(args: &[String]) -> Result<i32> {
    let command = args.first().ok_or("expected an installer command")?;
    let options = options(&args[1..])?;
    if !matches!(
        command.as_str(),
        "setup" | "install" | "update" | "trust" | "uninstall" | "status"
    ) {
        return Err(format!("unknown installer command: {command}"));
    }
    let scope = selected_scope(&options)?;
    if options.workspace.is_some() && !options.antigravity && !options.copilot && !options.recover {
        return Err("--workspace requires --antigravity, --copilot, or --recover".into());
    }
    if (options.antigravity || options.copilot || options.workspace.is_some())
        && !matches!(
            command.as_str(),
            "setup" | "install" | "uninstall" | "status"
        )
        && !options.recover
    {
        return Err("workspace options require setup, install, uninstall or status".into());
    }
    if options.copilot && options.workspace.is_none() {
        return Err("--copilot requires --workspace".into());
    }
    if command == "status" {
        return status::show(&scope, &options, None);
    }
    if !options.recover && command != "uninstall" {
        check_harness_homes(&scope)?;
    }
    let config_file =
        if !options.recover && matches!(command.as_str(), "setup" | "install" | "update") {
            let file = settings::user_config_file(&scope.home, options.home.is_some())?;
            migration::preflight(&scope, &file)?;
            Some(file)
        } else {
            None
        };
    let _lock = acquire_lock(&scope)?;
    if pending_upgrade(&scope)? {
        return Err(
            "operator upgrade recovery is pending; run awb upgrade --recover before changing setup"
                .into(),
        );
    }
    let legacy_lock = scope.home.join(".local/state/agent-workbench/lock.d");
    match fs::symlink_metadata(&legacy_lock) {
        Ok(_) => return Err(format!("legacy installer lock exists at {}; finish or recover the legacy operation before native setup", legacy_lock.display())),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(io_err(&legacy_lock, error)),
    }
    if recover(&scope)? {
        eprintln!("recovered interrupted native installation");
    }
    if options.recover {
        return Ok(0);
    }
    let prior = load_state(&scope)?;
    match command.as_str() {
        "setup" | "install" | "update" => {
            if command == "update" && prior.is_none() && legacy_state(&scope)?.is_none() {
                return Err("AWB setup is missing; run awb setup first".into());
            }
            let invoked = fs::canonicalize(env::current_exe().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
            install_state(
                &scope,
                config_file.as_deref().expect("setup config was selected"),
                &invoked,
                prior,
                &options,
                true,
            )?;
            let state = load_state(&scope)?.ok_or("installed ownership state is missing")?;
            println!(
                "AWB {VERSION} setup verified at {}",
                state.executable.display()
            );
            if state.artifacts.contains_key(BINARY)
                && !alias_paths("awb")
                    .iter()
                    .any(|path| resolves_to(path, &state.executable))
            {
                println!(
                    "Add {} to PATH to use awb and agent-workbench",
                    scope.home.join(".local/bin").display()
                );
            }
        }
        "trust" => {
            let mut state = prior.ok_or("native setup is missing; run awb setup before trust")?;
            ensure_runtime(&scope, &state)?;
            let invoked = env::current_exe().map_err(|e| e.to_string())?;
            if state.release != VERSION
                || hash(&read_bounded(&invoked, BINARY_LIMIT)?) != state.executable_hash
            {
                return Err("run trust using the verified installed AWB release".into());
            }
            let mut changes = Vec::new();
            registration::plan(&scope, &mut state, None, &options, "trust", &mut changes)?;
            let changed = !changes.is_empty();
            changes.push(scope.change(STATE, Snapshot::file(&json_bytes(&state)?, 0o600))?);
            transact(&scope, changes)?;
            let trust = registration::verify_codex(&scope, &state)?;
            if trust.is_empty() || trust.values().any(|value| value != "trusted") {
                return Err("managed Codex trust was not verified after publishing".into());
            }
            println!(
                "{}",
                if changed {
                    "Verified managed Codex hooks are trusted"
                } else {
                    "Codex hooks already trusted"
                }
            );
        }
        "uninstall" => {
            let Some(state) = prior else {
                if legacy_state(&scope)?.is_some() {
                    return Err("legacy setup is present; use its uninstaller or complete the native migration first".into());
                }
                println!("Native setup is already absent");
                return Ok(0);
            };
            let package = (state.executable != scope.home.join(BINARY)
                && state.executable.is_file())
            .then(|| state.executable.clone());
            let retained = uninstall_state(&scope, state, &options)?;
            if scope.workspace.is_some() {
                println!("Selected workspace registration removed");
            } else {
                println!("Managed native setup removed");
                if let Some(executable) = package {
                    println!(
                        "Package-manager installation remains at {}",
                        executable.display()
                    );
                }
                for path in retained {
                    println!("Retained changed file at {path}");
                }
            }
        }
        _ => unreachable!(),
    }
    Ok(0)
}

fn selected_scope(options: &Options) -> Result<Scope> {
    let selected = options.home.clone().map_or_else(default_home, Ok)?;
    Ok(Scope {
        home: canonical_dir(&selected)?,
        workspace: options
            .workspace
            .as_deref()
            .map(canonical_dir)
            .transpose()?,
    })
}

/// Report setup and the CLI's local roster diagnostics for the same selected home.
pub fn status(args: &[String], roster: fn(&Path) -> Result<Value>) -> i32 {
    let report = || {
        if args.first().map(String::as_str) != Some("status") {
            return Err("expected status arguments".into());
        }
        let options = options(&args[1..])?;
        let scope = selected_scope(&options)?;
        let roster = roster(&scope.home);
        status::show(&scope, &options, Some(roster))
    };
    match report() {
        Ok(code) => code,
        Err(error) => {
            eprintln!("awb: {error}");
            1
        }
    }
}

pub fn run(args: &[String]) -> i32 {
    if args.first().is_some_and(|arg| arg == "upgrade") {
        return upgrade::run(args);
    }
    match run_inner(args) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("awb: {error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture {
        directory: tempfile::TempDir,
        scope: Scope,
        binary: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let home = directory.path().join("selected home's space");
            fs::create_dir(&home).unwrap();
            let home = canonical_dir(&home).unwrap();
            let binary = directory.path().join("downloaded-awb");
            fs::write(&binary, b"native release fixture").unwrap();
            let scope = Scope {
                home,
                workspace: None,
            };
            Self {
                directory,
                scope,
                binary,
            }
        }

        fn write(&self, target: &str, bytes: &[u8]) {
            publish(
                &self.scope.path(target).unwrap(),
                &Snapshot::file(bytes, 0o600),
            )
            .unwrap();
        }

        fn read(&self, target: &str) -> Option<Vec<u8>> {
            self.scope.snapshot(target).unwrap().bytes().unwrap()
        }

        fn install(&self) -> Result<State> {
            install_state(
                &self.scope,
                &self.scope.home.join(migration::CONFIG),
                &self.binary,
                load_state(&self.scope)?,
                &Options::default(),
                false,
            )?;
            load_state(&self.scope)?.ok_or("fixture install state missing".into())
        }
    }

    #[test]
    fn matching_public_skill_is_checked_on_refresh_and_retained_on_uninstall() {
        let fixture = Fixture::new();
        let name = "workbench-setup/SKILL.md";
        let target = format!(".agents/skills/{name}");
        let bytes = skills::DATA
            .iter()
            .find(|(path, _)| *path == name)
            .unwrap()
            .1;
        let lock = json!({"version":3,"skills":{"workbench-setup":{
            "source":"onsager-ai/agent-workbench","sourceType":"github",
            "skillPath":format!("skills/{name}"),"commit":"a".repeat(40)
        }}});
        fixture.write(SKILL_LOCK, &json_bytes(&lock).unwrap());
        fixture.write(&target, bytes);
        let state = fixture.install().unwrap();
        assert!(state.retained_skill_files.contains(&target));
        assert!(state.artifacts[&target].matches(&fixture.scope.snapshot(&target).unwrap()));
        fixture.write(&target, b"user edit");
        assert!(fixture.install().unwrap_err().contains("edited"));
        assert_eq!(fixture.read(&target).unwrap(), b"user edit");
        fixture.write(&target, bytes);
        let state = fixture.install().unwrap();
        uninstall_state(&fixture.scope, state, &Options::default()).unwrap();
        assert_eq!(fixture.read(&target).unwrap(), bytes);
        assert_eq!(
            fixture.read(SKILL_LOCK).unwrap(),
            json_bytes(&lock).unwrap()
        );
    }

    #[test]
    fn fresh_setup_is_durable_repeat_safe_and_uninstall_is_scoped() {
        let fixture = Fixture::new();
        let unrelated = "model = \"local\"\n[projects.\"test\"]\ntrust_level = \"untrusted\"";
        let claude = br#"{"permissionMode":"local","hooks":{"Stop":[{"hooks":[{"type":"command","command":"private-hook"}]}]}}"#;
        fixture.write(CODEX_TOML, unrelated.as_bytes());
        fixture.write(CLAUDE, claude);
        fixture.write(CLAUDE_DOC, b"my own notes without a newline");
        fixture.write(SKILL_LOCK, br#"{"version":3,"skills":{"personal":{"source":"example/personal","commit":"pinned"}}}"#);
        let state = fixture.install().unwrap();
        assert_eq!(state.release, VERSION);
        assert_eq!(
            fixture.read(BINARY).unwrap().as_slice(),
            b"native release fixture"
        );
        assert!(fixture
            .scope
            .home
            .join(".agents/skills/workbench-setup/SKILL.md")
            .is_file());
        assert!(!fixture
            .scope
            .home
            .join(".agents/skills/workbench-setup/scripts")
            .exists());
        assert!(!fixture
            .scope
            .home
            .join(".agents/skills/workbench-setup/vendor")
            .exists());
        let (trust, harnesses) = registration::verify(&fixture.scope, &state).unwrap();
        assert!(trust.values().all(|state| state == "trusted"));
        assert_eq!(harnesses, BTreeSet::from(["claude", "codex"]));
        let native = context::status(&fixture.scope, &state).unwrap();
        assert_eq!(native["claude"]["autoCompactWindow"], "applied");
        assert_eq!(native["codex"]["model_auto_compact_token_limit"], "applied");
        let paths = [
            STATE, SKILL_LOCK, CODEX_TOML, CLAUDE, CODEX, SHARED, CLAUDE_DOC, BINARY,
        ];
        let before = paths.map(|target| fixture.read(target));
        fixture.install().unwrap();
        assert_eq!(paths.map(|target| fixture.read(target)), before);
        uninstall_state(&fixture.scope, state, &Options::default()).unwrap();
        assert_eq!(
            fixture.read(CODEX_TOML).as_deref(),
            Some(unrelated.as_bytes())
        );
        assert_eq!(
            fixture.read(CLAUDE_DOC).as_deref(),
            Some(b"my own notes without a newline".as_slice())
        );
        let doc = document(&fixture.scope.snapshot(CLAUDE).unwrap(), CLAUDE).unwrap();
        assert_eq!(doc["permissionMode"], "local");
        assert!(doc.get("autoCompactWindow").is_none());
        assert_eq!(
            doc["hooks"]["Stop"][0]["hooks"][0]["command"],
            "private-hook"
        );
        let lock = document(&fixture.scope.snapshot(SKILL_LOCK).unwrap(), SKILL_LOCK).unwrap();
        assert_eq!(lock["skills"]["personal"]["commit"], "pinned");
        assert_eq!(lock["skills"].as_object().unwrap().len(), 1);
        assert!(fixture.read(BINARY).is_none());
    }

    #[test]
    fn codex_context_conflict_aborts_the_shared_registration_transaction() {
        let fixture = Fixture::new();
        let claude = br#"{"env":{"OTHER":"keep"}}"#;
        let codex = b"model_auto_compact_token_limit = 410000 # user setting\n";
        fixture.write(CLAUDE, claude);
        fixture.write(CODEX_TOML, codex);
        assert!(fixture
            .install()
            .unwrap_err()
            .contains("edited codex setting: model_auto_compact_token_limit"));
        assert_eq!(fixture.read(CLAUDE).as_deref(), Some(claude.as_slice()));
        assert_eq!(fixture.read(CODEX_TOML).as_deref(), Some(codex.as_slice()));
        for target in [STATE, JOURNAL, CODEX, BINARY] {
            assert!(fixture.read(target).is_none());
        }
    }

    #[test]
    fn a_persistent_npm_artifact_is_the_only_native_executable() {
        let fixture = Fixture::new();
        let prefix = fixture.directory.path().join("npm prefix");
        let modules = if cfg!(windows) {
            "node_modules"
        } else {
            "lib/node_modules"
        };
        let package_name = bundled_executable_name().unwrap();
        let package_name = package_name.strip_suffix(env::consts::EXE_SUFFIX).unwrap();
        let package = prefix.join(modules).join("@onsager").join(package_name);
        let binary = package.join("bin").join(executable_name());
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(&binary, b"native package fixture").unwrap();
        let bin = format!("bin/{}", executable_name());
        fs::write(
            package.join("package.json"),
            json_bytes(&json!({
                "name":format!("@onsager/{package_name}"),"version":VERSION,
                "bin":{"awb":bin,"agent-workbench":bin}
            }))
            .unwrap(),
        )
        .unwrap();
        #[cfg(windows)]
        fs::write(
            prefix.join("awb.cmd"),
            format!(
                "{}\"%dp0%\\node_modules\\@onsager\\{package_name}\\bin\\awb.exe\"   %*\r\n",
                "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n",
            )
        ).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let binary = fs::canonicalize(binary).unwrap();
        install_state(
            &fixture.scope,
            &fixture.scope.home.join(migration::CONFIG),
            &binary,
            None,
            &Options::default(),
            false,
        )
        .unwrap();
        let state = load_state(&fixture.scope).unwrap().unwrap();
        assert_eq!(state.executable, binary);
        assert!(fixture.read(BINARY).is_none());
        assert_eq!(fixture.scope.snapshot(ALIAS).unwrap(), Snapshot::Missing);
        uninstall_state(&fixture.scope, state, &Options::default()).unwrap();
        assert!(binary.is_file());
    }

    #[test]
    fn trust_refuses_drift_before_changing_the_toml() {
        let fixture = Fixture::new();
        let mut state = fixture.install().unwrap();
        let original = fixture.read(CODEX_TOML).unwrap();
        let mut current = document(&fixture.scope.snapshot(CODEX).unwrap(), CODEX).unwrap();
        current["hooks"]["Stop"][0]["hooks"][0]["command"] = json!("foreign-command");
        fixture.write(CODEX, &json_bytes(&current).unwrap());
        let mut changes = Vec::new();
        assert!(registration::plan(
            &fixture.scope,
            &mut state,
            None,
            &Options::default(),
            "trust",
            &mut changes
        )
        .unwrap_err()
        .contains("missing or edited"));
        assert!(changes.is_empty());
        assert_eq!(fixture.read(CODEX_TOML).unwrap(), original);
        assert!(fixture.install().is_err());
        status::verify(&fixture.scope, &state).unwrap_err();
    }

    #[test]
    fn foreign_executable_or_skill_conflicts_leave_files_in_place() {
        let fixture = Fixture::new();
        fixture.write(BINARY, b"someone else's executable");
        assert!(fixture.install().unwrap_err().contains("unowned"));
        assert!(fixture.read(STATE).is_none());
        assert_eq!(
            fixture.read(BINARY).unwrap().as_slice(),
            b"someone else's executable"
        );

        let fixture = Fixture::new();
        let target = ".agents/skills/workbench-setup/SKILL.md";
        fixture.write(target, b"personal fork");
        assert!(fixture.install().unwrap_err().contains("independently"));
        assert_eq!(fixture.read(target).unwrap().as_slice(), b"personal fork");
        assert!(fixture.read(BINARY).is_none());
    }

    #[test]
    fn recovery_uses_a_crash_released_lock_and_rolls_back_only_matching_snapshots() {
        let fixture = Fixture::new();
        let scope = &fixture.scope;
        let first = acquire_lock(scope).unwrap();
        assert!(acquire_lock(scope).is_err());
        drop(first);
        let _second = acquire_lock(scope).unwrap();
        fixture.write(SHARED, b"earlier notes");
        let change = scope
            .change(SHARED, Snapshot::file(b"published work", 0o600))
            .unwrap();
        let journal = Journal {
            schema: 1,
            workspace: None,
            changes: vec![change],
        };
        fixture.write(JOURNAL, &json_bytes(&journal).unwrap());
        fixture.write(SHARED, b"published work");
        assert!(recover(scope).unwrap());
        assert_eq!(fixture.read(SHARED).unwrap().as_slice(), b"earlier notes");
        assert!(fixture.read(JOURNAL).is_none());

        fixture.write(JOURNAL, &json_bytes(&journal).unwrap());
        fixture.write(SHARED, b"later user edit");
        assert!(recover(scope).unwrap_err().contains("recovery conflict"));
        assert_eq!(fixture.read(SHARED).unwrap().as_slice(), b"later user edit");
        assert!(fixture.read(JOURNAL).is_some());
    }

    #[test]
    fn journal_cannot_point_at_private_or_arbitrary_paths() {
        let fixture = Fixture::new();
        let before = Snapshot::file(b"user data", 0o600);
        let journal = Journal {
            schema: 1,
            workspace: None,
            changes: vec![Change {
                target: ".ssh/config".into(),
                before: Snapshot::Missing,
                after: before,
            }],
        };
        fixture.write(JOURNAL, &json_bytes(&journal).unwrap());
        assert!(recover(&fixture.scope).unwrap_err().contains("invalid"));
        assert!(!fixture.scope.home.join(".ssh").exists());
    }

    #[test]
    fn pending_operator_upgrade_blocks_regular_recovery() {
        let fixture = Fixture::new();
        let marker = fixture.scope.home.join(NATIVE_UPGRADE);
        publish(&marker, &Snapshot::file(b"pending", 0o600)).unwrap();
        let home = path_text(&fixture.scope.home).unwrap();
        let error =
            run_inner(&["install".into(), "--home".into(), home, "--recover".into()]).unwrap_err();
        assert!(error.contains("operator upgrade recovery"));
        assert!(fixture.read(STATE).is_none());
    }

    #[test]
    fn workspace_registration_uses_the_selected_home_and_keeps_other_hooks() {
        let mut fixture = Fixture::new();
        let workspace = fixture.directory.path().join("workspace's space");
        fs::create_dir(&workspace).unwrap();
        fixture.scope.workspace = Some(canonical_dir(&workspace).unwrap());
        fixture.write(ANTIGRAVITY, br#"{"unrelated":{"enabled":true}}"#);
        let options = Options {
            antigravity: true,
            copilot: true,
            workspace: Some(workspace),
            ..Default::default()
        };
        install_state(
            &fixture.scope,
            &fixture.scope.home.join(migration::CONFIG),
            &fixture.binary,
            None,
            &options,
            false,
        )
        .unwrap();
        let state = load_state(&fixture.scope).unwrap().unwrap();
        let config = document(&fixture.scope.snapshot(COPILOT).unwrap(), COPILOT).unwrap();
        assert_eq!(
            config["hooks"]["preToolUse"][0]["args"][3],
            path_text(&fixture.scope.home).unwrap()
        );
        let (_, harnesses) = registration::verify(&fixture.scope, &state).unwrap();
        assert_eq!(
            harnesses,
            BTreeSet::from(["antigravity", "claude", "codex", "copilot"])
        );
        uninstall_state(&fixture.scope, state, &options).unwrap();
        assert!(fixture.read(COPILOT).is_none());
        assert_eq!(
            document(&fixture.scope.snapshot(ANTIGRAVITY).unwrap(), ANTIGRAVITY).unwrap(),
            json!({"unrelated":{"enabled":true}})
        );
        assert!(load_state(&fixture.scope)
            .unwrap()
            .unwrap()
            .workspace
            .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn legacy_install_keeps_personal_data_and_replaces_exact_handlers() {
        let fixture = Fixture::new();
        let home = &fixture.scope.home;
        let old_block =
            "<!-- BEGIN agent-workbench -->\nold template\n<!-- END agent-workbench -->\n";
        let private = "<!-- BEGIN agent-workbench personal -->\nprivate notes\n<!-- END agent-workbench personal -->\n";
        fixture.write(SHARED, format!("{old_block}{private}").as_bytes());
        publish(
            &home.join(CODEX_DOC),
            &Snapshot::Link {
                target: "../.agents/AGENTS.md".into(),
            },
        )
        .unwrap();
        fixture.write(CLAUDE_DOC, b"@~/.agents/AGENTS.md\n");
        let adapter = home.join(".agents/skills/orchestrate-harnesses/scripts/policy-hook");
        let workers = home.join(".local/state/agent-workbench/workers.json");
        let claude_command = registration::legacy_test_command(&adapter, &workers, false);
        let codex_command = registration::legacy_test_command(&adapter, &workers, true);
        let claude = json!({"matcher":".*","hooks":[{"type":"command","command":claude_command}]});
        let codex = json!({"matcher":"^exec_command$","hooks":[{"type":"command","command":codex_command,"timeout":30}]});
        fixture.write(
            CLAUDE,
            &json_bytes(&json!({
                "env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"310000","OTHER":"keep"},
                "hooks":{"PreToolUse":[claude]}
            }))
            .unwrap(),
        );
        fixture.write(
            CODEX,
            &json_bytes(&json!({"hooks":{"PreToolUse":[codex]}})).unwrap(),
        );
        let old_alias = b"known legacy alias fixture";
        fixture.write(ALIAS, old_alias);
        fixture.write(LEGACY, &json_bytes(&json!({
            "schema":2,"release":"0.4.0","version":"0.4.0", "target":"../.agents/AGENTS.md",
            "block_text":old_block,"block_hash":hash(old_block.as_bytes()),
            "hooks":[claude],"codex_hooks":[codex], "launcher_hash":hash(old_alias),
            "native":{"claude":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"300000"}},
            "created":{"shared":true,"claude":true}, "import_added":true, "import_suffix":"@~/.agents/AGENTS.md\n"
        })).unwrap());
        let paths = [CLAUDE, CODEX, CODEX_TOML, LEGACY, LEGACY_ARCHIVE, STATE];
        let before = paths.map(|target| fixture.read(target));
        assert!(fixture
            .install()
            .unwrap_err()
            .contains("CLAUDE_CODE_AUTO_COMPACT_WINDOW"));
        assert_eq!(paths.map(|target| fixture.read(target)), before);
        let mut claude_config = document(&fixture.scope.snapshot(CLAUDE).unwrap(), CLAUDE).unwrap();
        claude_config["env"]["CLAUDE_CODE_AUTO_COMPACT_WINDOW"] = json!("300000");
        fixture.write(CLAUDE, &json_bytes(&claude_config).unwrap());
        let state = fixture.install().unwrap();
        let claude_config = document(&fixture.scope.snapshot(CLAUDE).unwrap(), CLAUDE).unwrap();
        assert_eq!(claude_config["env"], json!({"OTHER":"keep"}));
        assert_eq!(claude_config["autoCompactWindow"], 300000);
        assert!(fixture.read(LEGACY).is_none());
        assert!(fixture.read(LEGACY_ARCHIVE).is_some());
        assert!(fixture.read(SHARED).unwrap().ends_with(private.as_bytes()));
        assert!(!String::from_utf8(fixture.read(CODEX).unwrap())
            .unwrap()
            .contains("scripts/policy-hook"));
        uninstall_state(&fixture.scope, state, &Options::default()).unwrap();
        assert_eq!(fixture.read(SHARED).as_deref(), Some(private.as_bytes()));
        assert!(fixture.read(LEGACY_ARCHIVE).is_some());
    }
}
