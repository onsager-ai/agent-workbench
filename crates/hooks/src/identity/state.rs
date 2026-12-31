use super::sqlite::Database;
use super::{exact_field, field, has, nonblank, session_id, sha256};
use crate::canonical_prefix;
use policy::builtins::{LiveRules, LIVE_POLICY_UNAVAILABLE};
use serde_json::{Map, Value};
use std::{
    env, fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

const WORKERS_LIMIT: u64 = 1024 * 1024;

pub(super) struct Paths {
    pub home: PathBuf,
    pub state: PathBuf,
    pub t3: PathBuf,
    pub ambient: Option<String>,
}

impl Paths {
    pub(super) fn local(home: &Path, state: &Path) -> Self {
        let t3 = env_path("T3CODE_HOME").unwrap_or_else(|| home.join(".t3"));
        let ambient = env::var("T3CODE_THREAD_ID")
            .ok()
            .and_then(|id| nonblank(&id).map(str::to_owned));
        Self {
            home: home.to_owned(),
            state: state.to_owned(),
            t3: t3.join("userdata"),
            ambient,
        }
    }

    pub(super) fn read(&self, name: &str, limit: u64) -> io::Result<Vec<u8>> {
        read(&self.state.join(name), limit)
    }

    pub(super) fn json(&self, name: &str, limit: u64) -> io::Result<Value> {
        Ok(serde_json::from_slice(&self.read(name, limit)?)?)
    }

    pub(super) fn environment(&self) -> Option<String> {
        let bytes = read(&self.t3.join("environment-id"), 1023).ok()?;
        nonblank(std::str::from_utf8(&bytes).ok()?).map(str::to_owned)
    }

    pub(super) fn database(&self) -> Slot<Database> {
        database(&self.t3)
    }
}

pub(super) fn database(t3_userdata: &Path) -> Slot<Database> {
    let path = t3_userdata.join("statev2.sqlite");
    match checked_file(&path) {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Slot::Absent,
        Err(_) => return Slot::Invalid,
    }
    for suffix in [
        "statev2.sqlite-wal",
        "statev2.sqlite-shm",
        "statev2.sqlite-journal",
    ] {
        match checked_file(&t3_userdata.join(suffix)) {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Slot::Invalid,
        }
    }
    match Database::open(&path) {
        Ok(db) => Slot::Resolved(db),
        Err(()) => Slot::Invalid,
    }
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "untrusted hook state")
}

fn owner(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o022 == 0
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        true
    }
}

pub(super) fn trusted_directory(path: &Path) -> io::Result<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(invalid());
    }
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || !owner(&metadata) {
        return Err(invalid());
    }
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor)?;
        if !metadata.is_dir() {
            return Err(invalid());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let uid = unsafe { libc::geteuid() };
            if (metadata.uid() != uid && metadata.uid() != 0)
                || (metadata.mode() & 0o022 != 0 && metadata.mode() & 0o1000 == 0)
            {
                return Err(invalid());
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // Reject junctions and other filesystem reparse points.
            if metadata.file_attributes() & 0x400 != 0 {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

fn checked_file(path: &Path) -> io::Result<fs::Metadata> {
    trusted_directory(path.parent().ok_or_else(invalid)?)?;
    let metadata = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(invalid());
        }
    }
    if metadata.is_file() && owner(&metadata) {
        Ok(metadata)
    } else {
        Err(invalid())
    }
}

pub(super) fn open(path: &Path) -> io::Result<fs::File> {
    let expected = checked_file(path)?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    // Reject symlinks and avoid blocking on a replaced special file.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let actual = file.metadata()?;
    if !actual.is_file() || !owner(&actual) || expected.len() != actual.len() {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if expected.ino() != actual.ino() || expected.dev() != actual.dev() {
            return Err(invalid());
        }
    }
    Ok(file)
}

pub(super) fn read(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    bounded(open(path)?, limit)
}

#[cfg(unix)]
pub(super) fn private_bytes(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    use std::os::unix::fs::MetadataExt;
    let file = open(path)?;
    if file.metadata()?.mode() & 0o7777 != 0o600 {
        return Err(invalid());
    }
    bounded(file, limit)
}

fn bounded(file: fs::File, limit: u64) -> io::Result<Vec<u8>> {
    let length = file.metadata()?.len();
    if length > limit {
        return Err(invalid());
    }
    let mut bytes = Vec::with_capacity(length as usize);
    file.take(length + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 == length {
        Ok(bytes)
    } else {
        Err(invalid())
    }
}

pub(super) enum Slot<T> {
    Absent,
    Invalid,
    Ambiguous,
    Resolved(T),
}

impl<T> Slot<T> {
    pub(super) fn get(&self) -> Option<&T> {
        match self {
            Self::Resolved(value) => Some(value),
            _ => None,
        }
    }
}

pub(super) struct Thread {
    pub id: String,
    pub projection: Value,
}

impl Thread {
    pub(super) fn top(&self) -> bool {
        self.projection["lineage"].get("relationshipToParent") == Some(&Value::Null)
    }

    pub(super) fn child(&self) -> bool {
        self.projection["lineage"]["relationshipToParent"] == "subagent"
    }

    pub(super) fn parent(&self) -> Option<&str> {
        exact_field(&self.projection["lineage"], "parentThreadId")
    }

    pub(super) fn project(&self) -> Option<&str> {
        exact_field(&self.projection, "projectId")
    }

    pub(super) fn provider(&self) -> Option<&str> {
        exact_field(&self.projection, "providerInstanceId")
    }

    pub(super) fn model(&self) -> Option<&str> {
        exact_field(&self.projection["modelSelection"], "model")
    }
}

pub(super) fn thread(db: &Database, id: &str) -> Slot<Thread> {
    const SQL: &str = "SELECT json_object(
            'lineage', json_extract(payload_json, '$.lineage'),
            'projectId', json_extract(payload_json, '$.projectId'),
            'deletedAt', json_extract(payload_json, '$.deletedAt'),
            'providerInstanceId', json_extract(payload_json, '$.providerInstanceId'),
            'modelSelection', json_object('model', json_extract(payload_json, '$.modelSelection.model')))
        FROM orchestration_v2_projection_threads WHERE thread_id = ?1 LIMIT 2";
    match db.json(SQL, &[Some(id)], 2) {
        Ok(mut rows) if rows.len() == 1 => Slot::Resolved(Thread {
            id: id.to_owned(),
            projection: rows.remove(0),
        }),
        _ => Slot::Invalid,
    }
}

pub(super) fn native_thread(db: &Database, native: &str, driver: &str) -> Slot<Thread> {
    const SQL: &str = "SELECT DISTINCT thread_id FROM orchestration_v2_projection_provider_threads
        WHERE driver = ?1 AND owner_node_id IS NULL
          AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?2 LIMIT 2";
    match db.query(SQL, &[Some(driver), Some(native)], 2) {
        Ok(rows) if rows.is_empty() => Slot::Absent,
        Ok(rows) if rows.len() == 1 => thread(db, &rows[0]),
        Ok(_) => Slot::Ambiguous,
        Err(()) => Slot::Invalid,
    }
}

pub(super) fn active_run(db: &Database, id: &str) -> Option<String> {
    let mut runs = db
        .query(
            "SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ?1 AND status = 'running' LIMIT 2",
            &[Some(id)],
            2,
        )
        .ok()?;
    (runs.len() == 1).then(|| runs.remove(0))
}

pub(super) fn bound_worker_run(
    db: &Database,
    driver: &str,
    native: &str,
    run: &str,
    instance: &str,
    model: &str,
    ambient: Option<&str>,
) -> Option<()> {
    let caller = native_thread(db, native, driver);
    let caller = caller.get().filter(|caller| caller.child())?;
    let parent_id = caller.parent().filter(|id| *id != caller.id)?;
    let project = caller.project()?;
    let parent = thread(db, parent_id);
    if caller.provider() != Some(instance)
        || caller.model() != Some(model)
        || !caller.projection["deletedAt"].is_null()
        || !parent.get().is_some_and(|parent| {
            parent.project() == Some(project) && parent.projection["deletedAt"].is_null()
        })
        || ambient.is_some_and(|id| id != caller.id)
        || active_run(db, &caller.id).as_deref() != Some(run)
    {
        return None;
    }

    // Keep owned provider rows in the count. A shared or reused native ID
    // cannot identify the caller, even if only one matching row is unowned.
    const SESSION: &str = "SELECT json_object(
            'id', json_extract(payload_json, '$.id'),
            'thread', thread_id,
            'owner', owner_node_id,
            'driver', json_extract(payload_json, '$.nativeThreadRef.driver'),
            'strength', json_extract(payload_json, '$.nativeThreadRef.strength'),
            'instance', json_extract(payload_json, '$.providerInstanceId'))
        FROM orchestration_v2_projection_provider_threads
        WHERE driver = ?1 AND json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?2
        LIMIT 2";
    let sessions = db.json(SESSION, &[Some(driver), Some(native)], 2).ok()?;
    let [session] = sessions.as_slice() else {
        return None;
    };
    let provider_thread = exact_field(session, "id")?;
    if session["thread"] != caller.id
        || !session["owner"].is_null()
        || session["driver"] != driver
        || session["strength"] != "strong"
        || session["instance"] != instance
    {
        return None;
    }

    // A native session can survive across runs. Check the active run's own
    // provider thread and execution settings against the mapped session.
    const RUN: &str = "SELECT json_object(
            'providerThreadId', json_extract(payload_json, '$.providerThreadId'),
            'providerInstanceId', json_extract(payload_json, '$.providerInstanceId'),
            'modelInstanceId', json_extract(payload_json, '$.modelSelection.instanceId'),
            'model', json_extract(payload_json, '$.modelSelection.model'))
        FROM orchestration_v2_projection_runs WHERE run_id = ?1 AND thread_id = ?2 LIMIT 2";
    let runs = db.json(RUN, &[Some(run), Some(&caller.id)], 2).ok()?;
    let [running] = runs.as_slice() else {
        return None;
    };
    (running["providerThreadId"] == provider_thread
        && running["providerInstanceId"] == instance
        && running["modelInstanceId"] == instance
        && running["model"] == model)
        .then_some(())
}

pub(super) fn enrolled(
    paths: &Paths,
    harness: &str,
    session: Option<&str>,
    caller: &Slot<Thread>,
) -> bool {
    let document = paths
        .json(&format!("{harness}-managers.json"), 64 * 1024)
        .ok();
    let Some(document) = document else {
        return false;
    };
    let includes = |key: &str, id: &str, valid: fn(&str) -> bool| {
        document[key].as_array().is_some_and(|rows| {
            rows.iter().all(|row| row.as_str().is_some_and(valid))
                && rows.iter().any(|row| row.as_str() == Some(id))
        })
    };
    let native =
        harness == "codex" && session.is_some_and(|id| includes("sessions", id, session_id));
    match caller {
        Slot::Resolved(row) if row.top() => {
            native || includes("threads", row.id.as_str(), |id| nonblank(id) == Some(id))
        }
        Slot::Absent => native,
        _ => false,
    }
}

pub(super) struct Profiles {
    document: Value,
    profile: Option<String>,
    checkout: Option<String>,
    effective_policy: Option<Value>,
    pub(super) live_rules: Result<Option<LiveRules>, &'static str>,
}

impl Profiles {
    pub(super) fn load(
        paths: &Paths,
        event: &Map<String, Value>,
        workers: Option<&Path>,
        cwd: Option<&Path>,
        live_scope: bool,
    ) -> io::Result<Option<Self>> {
        let default = paths.state.join("workers.json");
        let file = workers.unwrap_or(&default);
        let document: Value = match read(file, WORKERS_LIMIT) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        Self::from_document(
            document,
            &paths.home,
            crate::workers_home(file),
            event,
            cwd,
            live_scope,
        )
        .map(Some)
    }

    pub(super) fn from_document(
        document: Value,
        home: &Path,
        workers_home: Option<&Path>,
        event: &Map<String, Value>,
        cwd: Option<&Path>,
        live_scope: bool,
    ) -> io::Result<Self> {
        let base_policy = document["base"].get("policy");
        let enforce =
            live_scope && base_policy.is_some_and(|policy| policy["rule_mode"] == "enforce");
        if enforce
            && document
                .get("profile")
                .is_some_and(|value| !value.is_null())
            && exact_field(&document, "profile").is_none()
        {
            return Err(invalid());
        }
        // Native tier selection follows the tool directory. Caller policy
        // and observation limits stay anchored to the harness checkout.
        let cwd = cwd
            .map(Path::to_owned)
            .or_else(|| event.get("cwd").and_then(Value::as_str).map(PathBuf::from))
            .or_else(|| env::current_dir().ok())
            .map(|path| canonical_prefix(&path));
        let profile = profile_name(&document, cwd.as_deref())?.map(str::to_owned);
        let directory = if live_scope {
            match harness_directory(event) {
                Ok(path) => Some(path),
                Err(_) if enforce => return Err(invalid()),
                Err(_) => None,
            }
        } else {
            None
        };
        let checkout =
            profile_name(&document, directory.as_deref().or(cwd.as_deref()))?.map(str::to_owned);
        let mut result = Self {
            live_rules: Ok(None),
            document,
            profile,
            checkout,
            effective_policy: None,
        };
        if !valid_profile(result.selected())
            || !valid_profile(result.caller())
            || !result.base().is_object()
        {
            return Err(invalid());
        }
        result.live_rules =
            result.compose_rules(home, workers_home, directory.as_deref(), cwd.as_deref());
        Ok(result)
    }

    fn compose_rules(
        &mut self,
        home: &Path,
        workers_home: Option<&Path>,
        directory: Option<&Path>,
        cwd: Option<&Path>,
    ) -> Result<Option<LiveRules>, &'static str> {
        let base = &self.base()["policy"];
        if !base.is_object() {
            return Err(LIVE_POLICY_UNAVAILABLE);
        }
        let mode = base.get("rule_mode");
        let Some(checkout) = directory.filter(|_| mode.is_some_and(|mode| mode == "enforce"))
        else {
            return LiveRules::load(mode, self.policy().get("rules"));
        };
        let mut policy = self.caller()["policy"].clone();
        install::settings::apply_repository_policy(&mut policy, checkout, home, workers_home)
            .map_err(|_| LIVE_POLICY_UNAVAILABLE)?;
        let mut rules =
            LiveRules::load(mode, policy.get("rules"))?.ok_or(LIVE_POLICY_UNAVAILABLE)?;
        if let Some(target) = cwd.filter(|path| *path != checkout) {
            let mut target_policy = self.selected()["policy"].clone();
            install::settings::apply_repository_policy(
                &mut target_policy,
                target,
                home,
                workers_home,
            )
            .map_err(|_| LIVE_POLICY_UNAVAILABLE)?;
            if target_policy.get("rules") != policy.get("rules") {
                rules.restrict_with(
                    LiveRules::load(mode, target_policy.get("rules"))?
                        .ok_or(LIVE_POLICY_UNAVAILABLE)?,
                );
            }
        }
        self.effective_policy = Some(policy);
        Ok(Some(rules))
    }

    pub(super) fn selected(&self) -> &Value {
        match &self.profile {
            Some(id) => &self.document["profiles"][id],
            None => self.base(),
        }
    }

    pub(super) fn caller(&self) -> &Value {
        match &self.checkout {
            Some(id) => &self.document["profiles"][id],
            None => self.base(),
        }
    }

    pub(super) fn base(&self) -> &Value {
        &self.document["base"]
    }

    pub(super) fn policy(&self) -> &Value {
        self.effective_policy
            .as_ref()
            .unwrap_or_else(|| &self.caller()["policy"])
    }

    pub(super) fn for_directory(&self, cwd: &Path) -> io::Result<&Value> {
        let canonical = canonical_prefix(cwd);
        let config = match profile_name(&self.document, Some(&canonical))? {
            Some(id) => &self.document["profiles"][id],
            None => self.base(),
        };
        valid_profile(config).then_some(config).ok_or_else(invalid)
    }
}

fn harness_directory(event: &Map<String, Value>) -> io::Result<PathBuf> {
    let path = match event.get("cwd") {
        None | Some(Value::Null) => env::current_dir()?,
        Some(Value::String(path)) if !path.is_empty() => PathBuf::from(path),
        Some(_) => return Err(invalid()),
    };
    let path = fs::canonicalize(path)?;
    if path.is_dir() {
        Ok(path)
    } else {
        Err(invalid())
    }
}

fn profile_name<'a>(document: &'a Value, cwd: Option<&Path>) -> io::Result<Option<&'a str>> {
    for selection in document["select"].as_array().ok_or_else(invalid)? {
        let path = field(selection, "path").ok_or_else(invalid)?;
        let profile = field(selection, "profile").ok_or_else(invalid)?;
        if cwd.is_some_and(|cwd| cwd.starts_with(canonical_prefix(Path::new(path)))) {
            return Ok(Some(profile));
        }
    }
    Ok(field(document, "profile"))
}

fn valid_profile(config: &Value) -> bool {
    let Some(tiers) = config["tiers"].as_object() else {
        return false;
    };
    let Some(ladder) = config["ladder"].as_array() else {
        return false;
    };
    config["policy"].is_object()
        && !ladder.is_empty()
        && tiers.values().all(|tier| {
            field(tier, "model").is_some()
                && (!has(tier, "access")
                    || matches!(tier["access"].as_str(), Some("write" | "read-only")))
                && (!has(tier, "isolation")
                    || tier["isolation"].as_array().is_some_and(|modes| {
                        !modes.is_empty()
                            && modes.iter().all(|mode| {
                                mode == "shared"
                                    || (mode == "worktree" && tier["access"] != "read-only")
                            })
                    }))
        })
        && ladder.iter().all(|entry| {
            field(entry, "level").is_some()
                && (!has(entry, "approval") || entry["approval"] == "required")
                && entry["tiers"].as_array().is_some_and(|names| {
                    !names.is_empty()
                        && names
                            .iter()
                            .all(|name| name.as_str().is_some_and(|name| tiers.contains_key(name)))
                })
        })
}

pub(super) fn turn_path(paths: &Paths, harness: &str, id: &str) -> PathBuf {
    paths
        .state
        .join("manager-turns")
        .join(format!("{harness}-{}.json", sha256(id)))
}
