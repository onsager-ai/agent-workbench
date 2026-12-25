//! Plan the one-time import of authored v2 configuration into the v3 layout.
mod yaml_edit;

use super::*;
use serde_yaml::{Mapping, Value as Yaml};

#[cfg(target_os = "linux")]
pub(super) const CONFIG_DIR: &str = ".awb";
pub(super) const CONFIG: &str = ".awb/config.yml";
pub(super) const KEY: &str = ".awb/decide.key";
pub(super) const MARKER: &str = ".local/state/agent-workbench/config-v3-migrated";
const LEGACY_WORKERS: &str = ".config/agent-workbench/workers.yml";
const LEGACY_OPERATOR: &str = ".config/agent-workbench/operator.json";
const LEGACY_DECIDE: &str = ".config/agent-workbench/decide.json";
const CONFIG_LIMIT: u64 = 10 * 1024 * 1024;

pub(super) fn is_target(path: &str) -> bool {
    matches!(path, CONFIG | KEY | MARKER)
}

pub(super) fn valid_change(change: &Change) -> bool {
    let private = if cfg!(unix) { 0o600 } else { 0 };
    if change.after.file_mode(u32::MAX) != private {
        return false;
    }
    match change.target.as_str() {
        CONFIG => matches!(change.before, Snapshot::Missing | Snapshot::File { .. }),
        KEY => {
            change.before == Snapshot::Missing
                && change.after.bytes().ok().flatten().is_some_and(|bytes| {
                    std::str::from_utf8(&bytes).is_ok_and(|key| normalize_key(key).is_ok())
                })
        }
        MARKER => {
            change.before == Snapshot::Missing && change.after == Snapshot::file(b"1\n", 0o600)
        }
        _ => false,
    }
}

#[derive(Clone, Copy, Serialize)]
enum Source {
    Config,
    LegacyDecision,
    Key,
}

struct ReadFile {
    bytes: Vec<u8>,
    mode: u32,
}

impl ReadFile {
    fn fingerprint(&self) -> Fingerprint {
        Fingerprint::File {
            sha256: hash(&self.bytes),
            mode: self.mode,
        }
    }
}

fn read(
    home: &Path,
    path: &Path,
    external_root: &Path,
    source: Source,
) -> Result<Option<ReadFile>> {
    let label = |message: &str| {
        if matches!(source, Source::Key) && path != home.join(KEY) {
            format!(
                "{}: configured decision key {message}",
                external_root.join("config.yml").display()
            )
        } else {
            format!("{}: {message}", path.display())
        }
    };
    if let Ok(relative) = path.strip_prefix(home) {
        let relative = relative
            .to_str()
            .ok_or_else(|| label("must have a UTF-8 path"))?;
        checked(home, relative, false)
            .map_err(|_| label("is not an owned regular path without symlinks"))?;
    } else {
        settings::inspect_parents(path, external_root)
            .map_err(|_| label("is not an owned regular path without symlinks"))?;
        #[cfg(unix)]
        for dir in path
            .ancestors()
            .skip(1)
            .take_while(|dir| dir.starts_with(external_root))
        {
            use std::os::unix::fs::MetadataExt;
            match fs::symlink_metadata(dir) {
                Ok(info)
                    if info.is_dir()
                        && info.mode() & 0o022 == 0
                        && check_owner(dir, &info).is_ok() => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                _ => return Err(label("has an unsafe writable parent directory")),
            }
        }
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(label("could not open file safely")),
    };
    let info = file
        .metadata()
        .map_err(|_| label("could not inspect open file"))?;
    let current = fs::symlink_metadata(path).map_err(|_| label("changed while opening"))?;
    if !info.is_file() || !current.is_file() || check_owner(path, &info).is_err() {
        return Err(label("must be a regular file owned by the current user"));
    }
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::MetadataExt;
        if info.dev() != current.dev() || info.ino() != current.ino() {
            return Err(label("changed while opening"));
        }
        let mode = info.mode() & 0o7777;
        match source {
            Source::Key if mode != 0o600 => {
                return Err(label("must have mode 0600"));
            }
            Source::LegacyDecision if mode & 0o077 != 0 => {
                return Err(label("legacy decision config must be private (mode 0600)"));
            }
            _ => {}
        }
        if !path.starts_with(home) && mode & 0o7000 != 0 {
            return Err(label("must not have special permission bits"));
        }
        mode
    };
    #[cfg(not(unix))]
    let mode = 0;
    if info.len() > CONFIG_LIMIT {
        return Err(label("exceeds the configuration size limit"));
    }
    let mut bytes = Vec::new();
    file.take(CONFIG_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| label("could not read file"))?;
    if bytes.len() as u64 > CONFIG_LIMIT {
        return Err(label("exceeds the configuration size limit"));
    }
    Ok(Some(ReadFile { bytes, mode }))
}

#[derive(Clone, Serialize)]
pub(super) struct Input {
    pub path: PathBuf,
    pub fingerprint: Option<Fingerprint>,
    source: Source,
    external_root: PathBuf,
}

impl Input {
    #[cfg(target_os = "linux")]
    pub fn retained_key(&self) -> bool {
        matches!(self.source, Source::Key) && self.fingerprint.is_some()
    }

    pub fn verify(&self, home: &Path) -> Result<()> {
        if read(home, &self.path, &self.external_root, self.source)?
            .as_ref()
            .map(ReadFile::fingerprint)
            != self.fingerprint
        {
            return Err(if matches!(self.source, Source::Key) {
                "decision key changed during configuration migration".into()
            } else {
                format!(
                    "{}: changed during configuration migration",
                    self.path.display()
                )
            });
        }
        Ok(())
    }
}

pub(super) struct Plan {
    pub changes: Vec<Change>,
    pub inputs: Vec<Input>,
    pub personal: Option<String>,
    pub imported: usize,
    config_file: PathBuf,
    source: Option<String>,
    published: BTreeSet<PathBuf>,
}

impl Plan {
    fn observe(
        &mut self,
        scope: &Scope,
        path: impl AsRef<Path>,
        source: Source,
    ) -> Result<Option<ReadFile>> {
        let path = scope.home.join(path);
        let external_root = self.config_file.parent().expect("config file has a parent");
        let file = read(&scope.home, &path, external_root, source)?;
        self.inputs.push(Input {
            path,
            fingerprint: file.as_ref().map(ReadFile::fingerprint),
            source,
            external_root: external_root.to_owned(),
        });
        Ok(file)
    }

    fn add(&mut self, relative: &str, before: Snapshot, after: Snapshot) {
        self.published.insert(relative.into());
        self.changes.push(Change {
            target: relative.into(),
            before,
            after,
        });
    }

    pub fn verify(&self, scope: &Scope, published: bool) -> Result<()> {
        for input in &self.inputs {
            if published
                && input
                    .path
                    .strip_prefix(&scope.home)
                    .is_ok_and(|path| self.published.contains(path))
            {
                continue;
            }
            input.verify(&scope.home)?;
        }
        Ok(())
    }

    pub fn bundle(&self, home: &Path) -> Result<Vec<u8>> {
        settings::migration_bundle(home, &self.config_file, self.source.as_deref())
    }

    #[cfg(target_os = "linux")]
    pub fn reject_config_alias(&mut self, scope: &Scope) -> Result<()> {
        let alias = self.config_file.with_extension("yaml");
        if self.observe(scope, &alias, Source::Config)?.is_some() {
            return Err(format!(
                "{} is unsupported for pinned upgrades; use {}",
                alias.display(),
                self.config_file.display()
            ));
        }
        Ok(())
    }
}

type Additions = BTreeMap<Vec<String>, Mapping>;

fn import(
    current: &mut Mapping,
    incoming: Mapping,
    additions: &mut Additions,
    path: &mut Vec<String>,
    config: &Path,
    source: &str,
) -> Result<()> {
    for (key, value) in incoming {
        if let Some(existing) = current.get_mut(&key) {
            if *existing == value {
                continue;
            }
            path.push(key.as_str().expect("validated setting key").into());
            if let (Some(existing), Some(incoming)) =
                (existing.as_mapping_mut(), value.as_mapping())
            {
                import(existing, incoming.clone(), additions, path, config, source)?;
                path.pop();
            } else {
                return Err(format!(
                    "{} and {source}: conflicting setting {}; resolve the conflict and retry",
                    config.display(),
                    path.join(".")
                ));
            }
        } else {
            additions
                .entry(path.clone())
                .or_default()
                .insert(key.clone(), value.clone());
            current.insert(key, value);
        }
    }
    Ok(())
}

fn normalize_key(value: &str) -> Result<&str> {
    let value = value
        .strip_suffix("\r\n")
        .or_else(|| value.strip_suffix('\n'))
        .unwrap_or(value);
    if value.trim().is_empty() {
        return Err("decision key is empty".into());
    }
    if value.contains(['\r', '\n', '\0']) {
        return Err("decision key must be on one line without NUL bytes".into());
    }
    Ok(value)
}

fn decision(data: &ReadFile) -> Result<(Mapping, String)> {
    let data = registration::checked_json(&data.bytes, LEGACY_DECIDE)?;
    let (Some(endpoint), Some(model), Some(key)) = (
        data["endpoint"].as_str(),
        data["model"].as_str(),
        data["api_key"].as_str(),
    ) else {
        return Err(format!(
            "{LEGACY_DECIDE}: legacy decision config requires endpoint, model, and api_key strings"
        ));
    };
    if model.trim().is_empty() || model.contains('\0') {
        return Err(format!(
            "{LEGACY_DECIDE}: decision config model must be nonblank"
        ));
    }
    let endpoint =
        settings::decision_endpoint(endpoint).map_err(|e| format!("{LEGACY_DECIDE}: {e}"))?;
    let key = normalize_key(key).map_err(|e| format!("{LEGACY_DECIDE}: {e}"))?;
    let settings = Mapping::from_iter([
        (Yaml::from("endpoint"), Yaml::from(endpoint)),
        (Yaml::from("model"), Yaml::from(model)),
    ]);
    Ok((settings, key.into()))
}

fn relative_path(home: &Path, path: &Path) -> Option<String> {
    let mut normalized = PathBuf::new();
    for part in path.components() {
        if part == Component::ParentDir {
            normalized.pop();
        } else {
            normalized.push(part);
        }
    }
    let relative = normalized.strip_prefix(home).ok()?;
    (!relative.as_os_str().is_empty())
        .then(|| {
            relative
                .to_str()
                .map(|path| path.replace(std::path::MAIN_SEPARATOR, "/"))
        })
        .flatten()
}

fn worker_source(scope: &Scope) -> Result<String> {
    let actual_home = env::home_dir().and_then(|path| fs::canonicalize(path).ok());
    if actual_home.as_deref() == Some(&scope.home) {
        let xdg = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
        if let Some(xdg) = xdg.filter(|path| path.is_absolute()) {
            return relative_path(&scope.home, &xdg.join("agent-workbench/workers.yml"))
                .ok_or_else(|| {
                    "XDG_CONFIG_HOME selects a Worker migration source outside the selected home"
                        .into()
                });
        }
    }
    Ok(LEGACY_WORKERS.into())
}

fn utf8<'a>(file: &'a ReadFile, label: &str) -> Result<&'a str> {
    std::str::from_utf8(&file.bytes).map_err(|_| format!("{label}: invalid UTF-8"))
}

pub(super) fn custom_config(scope: &Scope, config_file: &Path) -> bool {
    config_file != scope.home.join(CONFIG)
}

pub(super) fn preflight(scope: &Scope, config_file: &Path) -> Result<()> {
    if custom_config(scope, config_file) {
        let config_dir = config_file.parent().expect("config file has a parent");
        let state_dir = scope.home.join(".local/state/agent-workbench");
        if state_dir.starts_with(config_dir) || config_dir.starts_with(state_dir.join("upgrade")) {
            return Err(format!(
                "AWB_HOME overlaps installer state: {}",
                config_dir.display()
            ));
        }
        // Reject a migration that cannot be published before creating installer locks.
        plan(scope, config_file)?;
    }
    Ok(())
}

pub(super) fn plan(scope: &Scope, config_path: &Path) -> Result<Plan> {
    let mut plan = Plan {
        changes: Vec::new(),
        inputs: Vec::new(),
        personal: None,
        imported: 0,
        config_file: config_path.to_owned(),
        source: None,
        published: BTreeSet::new(),
    };
    let marker = plan.observe(scope, MARKER, Source::Config)?;
    let completed = marker
        .as_ref()
        .map(|file| utf8(file, MARKER))
        .transpose()?
        .is_some();
    let user = plan.observe(scope, config_path, Source::Config)?;
    let user_source = user
        .as_ref()
        .map(|file| utf8(file, &config_path.display().to_string()))
        .transpose()?;
    let mut current = user_source
        .map(|source| settings::migration_layer(source, config_path, false))
        .transpose()?
        .unwrap_or_default();
    let has_decide = current.contains_key("decide");
    let mut additions = Additions::new();

    if !completed {
        let workers = worker_source(scope)?;
        if let Some(file) = plan.observe(scope, &workers, Source::Config)? {
            let data = settings::migration_layer(
                utf8(&file, &workers)?,
                &scope.home.join(&workers),
                true,
            )?;
            import(
                &mut current,
                data,
                &mut additions,
                &mut Vec::new(),
                config_path,
                &workers,
            )?;
            plan.imported += 1;
        }
        if let Some(file) = plan.observe(scope, LEGACY_OPERATOR, Source::Config)? {
            let data = registration::checked_json(&file.bytes, LEGACY_OPERATOR)?;
            if let Some(personal) =
                settings::operator_personal(&data, &scope.home.join(LEGACY_OPERATOR))?
            {
                let personal =
                    Mapping::from_iter([(Yaml::from("personal_skill"), Yaml::from(personal))]);
                import(
                    &mut current,
                    personal,
                    &mut additions,
                    &mut Vec::new(),
                    config_path,
                    LEGACY_OPERATOR,
                )?;
            }
            plan.imported += 1;
        }
    }

    let legacy = if completed {
        None
    } else {
        plan.observe(scope, LEGACY_DECIDE, Source::LegacyDecision)?
    };
    let legacy = legacy.as_ref().map(decision).transpose()?;
    if let Some((mut settings, ref credential)) = legacy {
        if !has_decide {
            settings.insert(Yaml::from("api_key_file"), Yaml::from("decide.key"));
        }
        let data = Mapping::from_iter([(Yaml::from("decide"), Yaml::Mapping(settings))]);
        import(
            &mut current,
            data,
            &mut additions,
            &mut Vec::new(),
            config_path,
            LEGACY_DECIDE,
        )?;
        decision_key(
            scope,
            &mut plan,
            current.get("decide").unwrap(),
            has_decide,
            Some(credential),
        )?;
        plan.imported += 1;
    } else if has_decide {
        decision_key(scope, &mut plan, current.get("decide").unwrap(), true, None)?;
    }
    if let Some(decide) = current.get("decide") {
        if decide.get("endpoint").is_none() || decide.get("model").is_none() {
            return Err(format!(
                "{}: decide requires endpoint and model",
                config_path.display()
            ));
        }
    }
    plan.personal = current
        .get("personal_skill")
        .and_then(Yaml::as_str)
        .map(str::to_owned);

    if plan.imported != 0 && (user.is_none() || !additions.is_empty()) {
        if custom_config(scope, config_path) {
            return Err(custom_write(config_path));
        }
        let yaml = if let Some(source) = user_source {
            yaml_edit::insert(source, &mut additions)?
        } else {
            let document: Mapping = std::iter::once((Yaml::from("version"), Yaml::from(3)))
                .chain(current.clone())
                .collect();
            serde_yaml::to_string(&document)
                .map_err(|_| "could not render migrated configuration")?
        };
        if yaml.len() as u64 > CONFIG_LIMIT {
            return Err(format!(
                "{CONFIG}: migrated settings exceed the configuration size limit"
            ));
        }
        if settings::migration_layer(&yaml, config_path, false)? != current {
            return Err(format!(
                "{CONFIG}: migration could not preserve the authored settings"
            ));
        }
        let before = user.as_ref().map_or(Snapshot::Missing, |file| {
            Snapshot::file(&file.bytes, file.mode)
        });
        plan.add(CONFIG, before, Snapshot::file(yaml.as_bytes(), 0o600));
        plan.source = Some(yaml);
    } else {
        plan.source = user_source.map(str::to_owned);
    }
    if plan.imported != 0 {
        plan.add(MARKER, Snapshot::Missing, Snapshot::file(b"1\n", 0o600));
    }
    Ok(plan)
}

fn custom_write(path: &Path) -> String {
    format!("migration requires writing {} outside the authorized configuration targets; migrate the AWB_HOME configuration before continuing", path.display())
}

fn decision_key(
    scope: &Scope,
    plan: &mut Plan,
    decide: &Yaml,
    required: bool,
    incoming: Option<&str>,
) -> Result<()> {
    let config_dir = plan.config_file.parent().expect("config file has a parent");
    let config_label = plan.config_file.display().to_string();
    let key_name = decide
        .get("api_key_file")
        .and_then(Yaml::as_str)
        .unwrap_or("decide.key");
    let file = settings::absolute(&config_dir.join(key_name))?;
    if let Some(relative) = relative_path(&scope.home, &file) {
        if (relative != KEY && allowed_target(&relative))
            || [LEGACY_DECIDE, JOURNAL, LOCK, CODEX_OVERRIDE].contains(&relative.as_str())
            || Path::new(&relative).starts_with(".local/state/agent-workbench/upgrade")
        {
            return Err(format!(
                "{config_label}: cannot use a configuration or transaction file as a decision key"
            ));
        }
    } else if !custom_config(scope, &plan.config_file) || !file.starts_with(config_dir) {
        return Err(format!(
            "{config_label}: configured decision key must be within the selected home or AWB_HOME"
        ));
    }
    if file == plan.config_file {
        return Err(format!(
            "{config_label}: cannot use a configuration or transaction file as a decision key"
        ));
    }
    let existing = plan.observe(scope, &file, Source::Key)?;
    match (existing, incoming) {
        (Some(existing), Some(incoming)) => {
            let key = normalize_key(utf8(&existing, "configured decision key")?)?;
            if key != incoming {
                return Err(format!("configured decision key and {LEGACY_DECIDE}: conflicting decision keys; resolve the conflict and retry"));
            }
        }
        (None, _) if required => {
            return Err(format!(
                "{config_label}: could not open decision key; provide a readable regular file"
            ))
        }
        (None, Some(incoming)) => {
            if custom_config(scope, &plan.config_file) {
                return Err(custom_write(&file));
            }
            if file != scope.home.join(KEY) {
                return Err(format!(
                    "{config_label}: cannot create a custom decision key during migration"
                ));
            }
            plan.add(
                KEY,
                Snapshot::Missing,
                Snapshot::file(incoming.as_bytes(), 0o600),
            );
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests;
