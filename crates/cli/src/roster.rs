use serde_json::{json, Value};
use std::collections::{BTreeSet, HashSet};
use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{self, Component, Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};
use tempfile::NamedTempFile;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const MAX_SNAPSHOT: usize = 40 * 1024;
const MAX_STATUS: usize = 64 * 1024;
const MAX_MODE: usize = 4096;
const MAX_SHADOW: u64 = 10 * 1024 * 1024;
const SHADOW_STOP: u64 = MAX_SHADOW - 512;
const DEADLINE: Duration = Duration::from_secs(5);

const SNAPSHOT: &str = "roster.json";
const STATUS: &str = "roster-status.json";
const MODE: &str = "identity-mode.json";
const CODEX: &str = "roster-codex-managers.json";
const ANTIGRAVITY: &str = "roster-antigravity-managers.json";
const ROSTER_RECOVERY: &str = "restore a verified copy of the last accepted roster, or move only roster.json aside and sync a newer generation if the last accepted generation is recorded";
const STATUS_RECOVERY: &str = "restore a verified copy of the last accepted roster or sync status";

pub fn run(args: &[String]) -> i32 {
    match run_inner(args) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("awb sync: {error}");
            1
        }
    }
}

fn run_inner(args: &[String]) -> Result<(), String> {
    let home = match args {
        [command, flag, home] if command == "sync" && flag == "--home" && !home.is_empty() => {
            PathBuf::from(home)
        }
        [command] if command == "sync" => {
            env::home_dir().ok_or("home directory is unavailable; supply --home")?
        }
        _ => return Err("usage: awb sync [--home HOME]".into()),
    };
    let home = absolute(&home)?;
    let root = state_root(&home, true)?;
    let t3_home = t3_home(&home);
    let cancellation = Cancellation::install()
        .map_err(|error| format!("could not register snapshot cancellation: {}", error.kind()))?;
    let (unchanged, generation) = sync_with(&root, &t3_home, |args| {
        let mut command = ostrom_command()?;
        command.args(args);
        run_snapshot(command, DEADLINE, || cancellation.requested())
    })?;
    let action = if unchanged { "unchanged" } else { "accepted" };
    println!("roster {action} at generation {generation}");
    Ok(())
}

fn absolute(input: &Path) -> Result<PathBuf, String> {
    let path = path::absolute(input).map_err(|error| format!("could not resolve path: {error}"))?;
    let mut normalized = PathBuf::new();
    for part in path.components() {
        if part == Component::ParentDir {
            normalized.pop();
        } else {
            normalized.push(part.as_os_str());
        }
    }
    Ok(normalized)
}

fn state_root(home: &Path, require_absolute: bool) -> Result<PathBuf, String> {
    choose_state_root(
        home,
        env::var_os("AGENT_WORKBENCH_STATE_HOME"),
        env::var_os("XDG_STATE_HOME"),
        require_absolute,
    )
}

fn choose_state_root(
    home: &Path,
    primary: Option<OsString>,
    xdg: Option<OsString>,
    require_absolute: bool,
) -> Result<PathBuf, String> {
    let base = primary
        .filter(|value| !value.is_empty())
        .or_else(|| xdg.filter(|value| !value.is_empty()))
        .map(PathBuf::from);
    if require_absolute && base.as_ref().is_some_and(|base| !base.is_absolute()) {
        return Err(
            "lane identity commands require the winning state-home override to be absolute".into(),
        );
    }
    absolute(
        &base
            .unwrap_or_else(|| home.join(".local/state"))
            .join("agent-workbench"),
    )
}

fn t3_home(home: &Path) -> PathBuf {
    env::var_os("T3CODE_HOME")
        .filter(|value| !value.is_empty())
        .map_or_else(|| home.join(".t3"), PathBuf::from)
}

fn invalid_data(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn owned(info: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid has no arguments and does not mutate memory.
        info.uid() == unsafe { libc::geteuid() }
    }
    #[cfg(not(unix))]
    {
        let _ = info;
        true
    }
}

fn is_reparse_point(info: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        info.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    {
        let _ = info;
        false
    }
}

fn present(file: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(file) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn check_directories(root: &Path) -> io::Result<()> {
    let ancestors: Vec<_> = root.ancestors().collect();
    for dir in ancestors.into_iter().rev() {
        match fs::symlink_metadata(dir) {
            Ok(info)
                if info.is_dir() && !is_reparse_point(&info) && (dir != root || owned(&info)) => {}
            Ok(_) => {
                return Err(invalid_data(
                    "roster state path must use owned state and real directories",
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn prepare_root(root: &Path) -> io::Result<()> {
    check_directories(root)?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        builder.mode(0o700);
        builder.create(root)?;
        check_directories(root)?;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))
    }
    #[cfg(not(unix))]
    {
        builder.create(root)?;
        check_directories(root)
    }
}

fn no_follow(options: &mut OpenOptions) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
}

fn check_regular(info: &fs::Metadata) -> io::Result<()> {
    if !info.is_file() || is_reparse_point(info) || !owned(info) {
        return Err(invalid_data(
            "local state file is not an owned regular file",
        ));
    }
    Ok(())
}

fn open_regular(path: &Path) -> io::Result<File> {
    check_regular(&fs::symlink_metadata(path)?)?;
    let mut options = OpenOptions::new();
    no_follow(options.read(true));
    let file = options.open(path)?;
    check_regular(&file.metadata()?)?;
    Ok(file)
}

fn read_bounded(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let file = open_regular(path)?;
    let size = file.metadata()?.len();
    if size > limit as u64 {
        return Err(invalid_data(
            "local state file is not a bounded regular file",
        ));
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != size {
        return Err(invalid_data("local state file changed while reading"));
    }
    Ok(bytes)
}

fn read_existing(path: &Path, limit: usize) -> io::Result<Option<Vec<u8>>> {
    match read_bounded(path, limit) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

struct RosterLock(File);

impl Drop for RosterLock {
    fn drop(&mut self) {
        // A concurrent fork can retain a duplicate until exec. Closing our
        // descriptor alone would leave the next sync blocked in that window.
        let _ = self.0.unlock();
    }
}

fn acquire_lock(root: &Path) -> io::Result<RosterLock> {
    let path = root.join("roster-sync.lock");
    if present(&path)? {
        check_regular(&fs::symlink_metadata(&path)?)?;
    }
    let mut options = OpenOptions::new();
    no_follow(options.read(true).write(true).create(true));
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    check_regular(&file.metadata()?)?;
    file.try_lock()
        .map_err(|error| io::Error::other(error.to_string()))?;
    Ok(RosterLock(file))
}

fn stage(path: &Path, bytes: &[u8]) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(path.parent().expect("state path has a parent"))?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    Ok(file)
}

fn persist(file: NamedTempFile, path: &Path) -> io::Result<()> {
    file.persist(path).map(|_| ()).map_err(|error| error.error)
}

struct Publication {
    path: PathBuf,
    next: NamedTempFile,
    previous: Option<NamedTempFile>,
}

impl Publication {
    fn stage(path: PathBuf, bytes: &[u8], previous: Option<&[u8]>) -> io::Result<Self> {
        Ok(Self {
            next: stage(&path, bytes)?,
            previous: previous.map(|bytes| stage(&path, bytes)).transpose()?,
            path,
        })
    }
}

fn publish(writes: Vec<Publication>) -> Result<(), String> {
    let mut committed: Vec<(PathBuf, Option<NamedTempFile>)> = Vec::new();
    for Publication {
        path,
        next,
        previous,
    } in writes
    {
        if let Err(error) = persist(next, &path) {
            let mut rollback_errors = Vec::new();
            for (file, backup) in committed.into_iter().rev() {
                let restored = match backup {
                    Some(bytes) => persist(bytes, &file),
                    None => fs::remove_file(&file),
                };
                if restored.is_err() {
                    // A failed restore must not leave a new manager projection in place.
                    if file.ends_with(CODEX) || file.ends_with(ANTIGRAVITY) {
                        let _ = fs::remove_file(&file);
                    }
                    rollback_errors.push(
                        file.file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
            }
            let mut message = format!("could not publish {}: {}", path.display(), error.kind());
            if !rollback_errors.is_empty() {
                message.push_str(&format!(
                    "; could not restore {}: {ROSTER_RECOVERY}",
                    rollback_errors.join(", ")
                ));
            }
            return Err(message);
        }
        committed.push((path, previous));
    }
    Ok(())
}

fn safe_generation(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&number))
        .then_some(number as u64)
}

fn exact_object(value: &Value, label: &str, fields: &[&str]) -> Result<(), String> {
    let fields_on_wire = value
        .as_object()
        .ok_or_else(|| format!("{label} must be an object"))?;
    if fields_on_wire.len() != fields.len()
        || !fields.iter().all(|key| fields_on_wire.contains_key(*key))
    {
        return Err(format!("{label} has missing or unsupported fields"));
    }
    Ok(())
}

fn bounded_string<'a>(
    value: &'a Value,
    label: &str,
    max: Option<usize>,
) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|text| !text.is_empty() && max.is_none_or(|max| text.encode_utf16().count() <= max))
        .ok_or_else(|| match max {
            Some(max) => format!("{label} must be a non-empty string of at most {max} characters"),
            None => format!("{label} must be a non-empty string"),
        })
}

fn wire_time(value: &Value, label: &str) -> Result<OffsetDateTime, String> {
    let text = bounded_string(value, label, None)?;
    let bytes = text.as_bytes();
    let format_error = || format!("{label} must be an RFC 3339 UTC timestamp ending in Z");
    if bytes.len() < 20 || !text.ends_with('Z') || bytes[10] != b'T' {
        return Err(format_error());
    }
    if bytes.len() > 20
        && (bytes.len() < 22
            || bytes[19] != b'.'
            || !bytes[20..bytes.len() - 1].iter().all(u8::is_ascii_digit))
    {
        return Err(format_error());
    }
    if &bytes[17..19] > b"59".as_slice() {
        return Err(format!("{label} must be a valid RFC 3339 UTC timestamp"));
    }
    OffsetDateTime::parse(text, &Rfc3339)
        .map_err(|_| format!("{label} must be a valid RFC 3339 UTC timestamp"))
}

fn lane_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('-')
        && id
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
}

fn validate_lane(lane: &Value, label: &str) -> Result<(), String> {
    exact_object(
        lane,
        label,
        &[
            "id",
            "name",
            "state",
            "role",
            "host",
            "env",
            "thread",
            "harness",
            "previous_threads",
            "paths",
            "repos",
        ],
    )?;
    let id = bounded_string(&lane["id"], &format!("{label}.id"), None)?;
    if !lane_id(id) || id.ends_with('-') {
        return Err(format!("{label}.id is invalid"));
    }
    bounded_string(&lane["name"], &format!("{label}.name"), Some(120))?;
    if !matches!(lane["state"].as_str(), Some("active" | "parked")) {
        return Err(format!("{label}.state is invalid"));
    }
    if !matches!(
        lane["role"].as_str(),
        Some("chief_pm" | "coordinator" | "lane" | "observer")
    ) {
        return Err(format!("{label}.role is invalid"));
    }
    for key in ["host", "env", "thread"] {
        if !lane[key].is_null() {
            bounded_string(&lane[key], &format!("{label}.{key}"), None)?;
        }
    }
    if !lane["harness"].is_null()
        && !matches!(
            lane["harness"].as_str(),
            Some("claude" | "codex" | "antigravity")
        )
    {
        return Err(format!("{label}.harness is invalid"));
    }
    if lane["state"] == "parked" && !lane["harness"].is_null() {
        return Err(format!("{label}.harness must be null for a parked lane"));
    }
    if owns_lane(lane)
        && ["host", "env", "thread"]
            .iter()
            .any(|&key| lane[key].is_null())
    {
        return Err(format!(
            "{label} active owned lane requires host, env, and thread"
        ));
    }
    let history = lane["previous_threads"]
        .as_array()
        .filter(|items| items.len() <= 5)
        .ok_or_else(|| {
            format!("{label}.previous_threads must be an array of at most five records")
        })?;
    let mut previous = None;
    for (index, thread) in history.iter().enumerate() {
        let item = format!("{label}.previous_threads[{index}]");
        exact_object(thread, &item, &["env", "thread", "moved_at"])?;
        for key in ["env", "thread"] {
            bounded_string(&thread[key], &format!("{item}.{key}"), None)?;
        }
        let moved_at = wire_time(&thread["moved_at"], &format!("{item}.moved_at"))?;
        let millis = moved_at.unix_timestamp() as i128 * 1000 + i128::from(moved_at.millisecond());
        if previous.is_some_and(|last| millis > last) {
            return Err(format!("{label}.previous_threads must be newest first"));
        }
        previous = Some(millis);
    }
    for (field, max) in [("paths", 256), ("repos", 128)] {
        let entries = lane[field]
            .as_array()
            .filter(|items| items.len() <= 16)
            .ok_or_else(|| format!("{label}.{field} must be an array of at most 16 strings"))?;
        for (index, entry) in entries.iter().enumerate() {
            bounded_string(entry, &format!("{label}.{field}[{index}]"), Some(max))?;
        }
    }
    Ok(())
}

fn owns_lane(lane: &Value) -> bool {
    lane["state"] == "active" && lane["role"] != "observer"
}

pub fn valid_snapshot(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() > MAX_SNAPSHOT {
        return Err("snapshot exceeds the 40 KB limit".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "snapshot is not valid UTF-8")?;
    let snapshot: Value = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text))
        .map_err(|_| "snapshot is not valid JSON")?;
    exact_object(
        &snapshot,
        "snapshot",
        &["schema", "generation", "as_of", "generated_at", "lanes"],
    )?;
    if snapshot["schema"] != "ostrom-roster/v1" {
        return Err("snapshot schema is unsupported".into());
    }
    safe_generation(&snapshot["generation"])
        .ok_or("snapshot generation must be a positive safe integer")?;
    wire_time(&snapshot["as_of"], "snapshot.as_of")?;
    wire_time(&snapshot["generated_at"], "snapshot.generated_at")?;
    if snapshot["as_of"] != snapshot["generated_at"] {
        return Err("snapshot timestamps must be equal".into());
    }
    let lanes = snapshot["lanes"]
        .as_array()
        .ok_or("snapshot.lanes must be an array")?;
    let mut ids = HashSet::new();
    let mut owners = HashSet::new();
    let mut previous = "";
    for (index, lane) in lanes.iter().enumerate() {
        validate_lane(lane, &format!("lanes[{index}]"))?;
        let id = lane["id"].as_str().unwrap();
        if !ids.insert(id) {
            return Err(format!("duplicate lane id: {id}"));
        }
        if id < previous {
            return Err("snapshot lanes must be sorted by id".into());
        }
        previous = id;
        if owns_lane(lane) && !owners.insert((lane["env"].as_str(), lane["thread"].as_str())) {
            return Err("an env/thread pair may own only one active lane".into());
        }
    }
    Ok(snapshot)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Missing,
    Invalid,
    Valid,
}

impl State {
    fn label(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Invalid => "invalid",
            Self::Valid => "valid",
        }
    }
}

#[derive(Default, serde::Serialize)]
struct Record {
    #[serde(skip_serializing_if = "Option::is_none")]
    generation: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_attempt_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    synced_at: Option<String>,
    last_failure: Option<String>,
}

impl Record {
    fn generation(&self) -> Option<u64> {
        self.generation.as_ref().and_then(safe_generation)
    }

    fn generation_unknown(&self, state: State) -> bool {
        self.generation == Some(Value::Null)
            || (state == State::Invalid && self.generation.is_none())
    }
}

fn parse_status_date(date: &str) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(date, &Rfc3339).ok().or_else(|| {
        if date.len() == 10 {
            OffsetDateTime::parse(&format!("{date}T00:00:00Z"), &Rfc3339).ok()
        } else {
            None
        }
    })
}

fn record_date(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    parse_status_date(text)?;
    Some(text.to_owned())
}

fn read_record(path: &Path) -> (Record, State) {
    let value: Value = match read_existing(path, MAX_STATUS) {
        Ok(None) => return (Record::default(), State::Missing),
        Ok(Some(bytes)) => match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => return (Record::default(), State::Invalid),
        },
        Err(_) => return (Record::default(), State::Invalid),
    };
    let generation = value
        .get("generation")
        .filter(|item| item.is_null() || safe_generation(item).is_some())
        .cloned();
    let record = Record {
        generation,
        last_attempt_at: record_date(&value["last_attempt_at"]),
        synced_at: record_date(&value["synced_at"]),
        last_failure: value["last_failure"].as_str().map(str::to_owned),
    };
    let valid = record.last_attempt_at.is_some()
        && (value.get("generation").is_none() || record.generation.is_some())
        && (value.get("synced_at").is_none()
            || (record.synced_at.is_some() && record.generation().is_some()))
        && (value.get("last_failure") == Some(&Value::Null) || record.last_failure.is_some());
    (record, if valid { State::Valid } else { State::Invalid })
}

struct Snapshot {
    bytes: Vec<u8>,
    value: Value,
}

impl Snapshot {
    fn decode(bytes: Vec<u8>) -> Result<Self, String> {
        let value = valid_snapshot(&bytes)?;
        Ok(Self { bytes, value })
    }

    fn generation(&self) -> u64 {
        safe_generation(&self.value["generation"]).expect("validated generation")
    }
}

fn environment_id(t3_home: &Path) -> Option<String> {
    let bytes = read_bounded(&t3_home.join("userdata/environment-id"), MAX_MODE).ok()?;
    let text = std::str::from_utf8(&bytes)
        .ok()?
        .trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}');
    (!text.is_empty()).then(|| text.to_owned())
}

fn enrolments(snapshot: &Snapshot, environment: Option<&str>) -> (Value, Value, Option<String>) {
    let mut codex = Vec::new();
    let mut antigravity = Vec::new();
    let mut labels = BTreeSet::new();
    if let Some(environment) = environment {
        for lane in snapshot.value["lanes"].as_array().expect("validated lanes") {
            if lane["state"] != "active" || lane["env"] != environment {
                continue;
            }
            labels.insert((
                lane["host"].as_str().unwrap_or("null"),
                lane["host"].as_str(),
            ));
            match lane["harness"].as_str() {
                Some("codex") => codex.push(&lane["thread"]),
                Some("antigravity") => antigravity.push(&lane["thread"]),
                _ => {}
            }
        }
    }
    let warning = (labels.len() > 1).then(|| {
        let labels: Vec<_> = labels
            .into_iter()
            .map(|(_, label)| label.unwrap_or(""))
            .collect();
        format!(
            "multiple roster host labels in local environment: {}",
            labels.join(", ")
        )
    });
    (
        json!({ "threads": codex }),
        json!({ "threads": antigravity }),
        warning,
    )
}

fn json_line(value: &impl serde::Serialize) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(value).expect("serializable roster state");
    bytes.push(b'\n');
    bytes
}

fn timestamp() -> String {
    let now = OffsetDateTime::now_utc();
    now.replace_nanosecond(now.millisecond() as u32 * 1_000_000)
        .expect("valid milliseconds")
        .format(&Rfc3339)
        .expect("valid UTC timestamp")
}

struct Response {
    code: i32,
    stdout: Vec<u8>,
}

fn sync_with(
    root: &Path,
    t3_home: &Path,
    fetch: impl FnOnce(&[String]) -> Result<Response, String>,
) -> Result<(bool, u64), String> {
    prepare_root(root)
        .map_err(|error| format!("could not prepare roster state directory: {error}"))?;
    let _lock =
        acquire_lock(root).map_err(|error| format!("could not lock roster state: {error}"))?;
    let roster = root.join(SNAPSHOT);
    let status = root.join(STATUS);
    let attempted = timestamp();
    let (mut previous, state) = read_record(&status);
    let mut roster_present = false;
    let mut accepted = None;

    let outcome = (|| {
        roster_present =
            present(&roster).map_err(|error| format!("could not inspect local roster: {error}"))?;
        if roster_present {
            accepted = read_bounded(&roster, MAX_SNAPSHOT)
                .ok()
                .and_then(|bytes| Snapshot::decode(bytes).ok());
            if accepted.is_none() {
                return Err(format!(
                    "local roster snapshot is present but invalid; {ROSTER_RECOVERY}"
                ));
            }
        }
        if let Some(last) = previous.generation() {
            if accepted
                .as_ref()
                .is_some_and(|snapshot| snapshot.generation() < last)
            {
                return Err(format!(
                    "local roster is older than last accepted generation {last}; {ROSTER_RECOVERY}"
                ));
            }
        }
        if accepted.is_none() && previous.generation_unknown(state) {
            return Err(format!(
                "last accepted generation is unknown; {STATUS_RECOVERY}"
            ));
        }
        let mut args = vec!["roster".to_owned(), "snapshot".to_owned()];
        if let Some(snapshot) = &accepted {
            args.extend([
                "--if-none-match".to_owned(),
                format!("\"ostrom-roster-v1-{}\"", snapshot.generation()),
            ]);
        }
        let response = fetch(&args)?;
        let candidate = select_candidate(response, accepted.as_ref(), previous.generation())?;
        let snapshot = candidate
            .as_ref()
            .or(accepted.as_ref())
            .expect("selected snapshot");
        let generation = snapshot.generation();
        let success = Record {
            generation: Some(json!(generation)),
            last_attempt_at: Some(attempted.clone()),
            synced_at: Some(attempted.clone()),
            last_failure: None,
        };
        publish_snapshot(
            root,
            t3_home,
            &success,
            snapshot,
            candidate.is_some(),
            accepted.as_ref(),
        )?;
        Ok((candidate.is_none(), generation))
    })();

    if let Err(error) = outcome {
        let known = previous
            .generation()
            .max(accepted.as_ref().map(Snapshot::generation));
        if state != State::Invalid || known.is_some() {
            previous.generation = known.map(|generation| json!(generation)).or_else(|| {
                (roster_present || previous.generation == Some(Value::Null)).then_some(Value::Null)
            });
            previous.last_attempt_at = Some(attempted);
            previous.last_failure = Some(error.clone());
            let record_failure = (|| {
                if present(&status)? {
                    check_regular(&fs::symlink_metadata(&status)?)?;
                }
                persist(stage(&status, &json_line(&previous))?, &status)
            })();
            if let Err(write_error) = record_failure {
                return Err(format!(
                    "{error}; could not save roster sync failure: {}",
                    write_error.kind()
                ));
            }
        }
        return Err(error);
    }
    outcome
}

fn select_candidate(
    response: Response,
    accepted: Option<&Snapshot>,
    previous: Option<u64>,
) -> Result<Option<Snapshot>, String> {
    match response.code {
        0 => {}
        1 => return Err("ostrom snapshot failed (transport, timeout, HTTP, or size limit)".into()),
        2 => return Err("ostrom snapshot rejected its invocation (usage error)".into()),
        3 if !response.stdout.is_empty() => {
            return Err("ostrom returned output for an unchanged snapshot".into())
        }
        3 if accepted.is_none() => {
            return Err("ostrom reported unchanged without a valid accepted roster".into())
        }
        3 => return Ok(None),
        code => {
            return Err(format!(
                "ostrom snapshot returned unexpected exit code {code}"
            ))
        }
    }
    let candidate = Snapshot::decode(response.stdout)?;
    let generation = candidate.generation();
    if let Some(previous) = previous {
        if generation < previous {
            return Err(format!("roster generation rollback: {generation} is older than last accepted generation {previous}"));
        }
        if accepted.is_none() && generation == previous {
            return Err(format!("cannot verify the snapshot bytes at last accepted generation {generation}; {ROSTER_RECOVERY}"));
        }
    }
    if let Some(accepted) = accepted {
        if generation < accepted.generation() {
            return Err("snapshot generation rollback rejected".into());
        }
        if generation == accepted.generation() {
            if candidate.bytes != accepted.bytes {
                return Err("snapshot bytes differ at the accepted generation".into());
            }
            return Ok(None);
        }
    }
    Ok(Some(candidate))
}

fn publish_snapshot(
    root: &Path,
    t3_home: &Path,
    status: &Record,
    snapshot: &Snapshot,
    changed: bool,
    accepted: Option<&Snapshot>,
) -> Result<(), String> {
    let environment = environment_id(t3_home);
    let (codex, antigravity, _) = enrolments(snapshot, environment.as_deref());
    let mut writes = Vec::new();
    let prepare = |path: PathBuf, bytes: &[u8], previous: Option<&[u8]>| {
        Publication::stage(path.clone(), bytes, previous)
            .map_err(|error| format!("could not stage {}: {}", path.display(), error.kind()))
    };
    for (name, enrolment) in [(CODEX, codex), (ANTIGRAVITY, antigravity)] {
        let path = root.join(name);
        let previous = read_existing(&path, MAX_STATUS)
            .map_err(|error| format!("could not read {}: {}", path.display(), error.kind()))?;
        // An unavailable local identity cannot leave existing enrolments active.
        if environment.is_some() || previous.is_some() {
            writes.push(prepare(path, &json_line(&enrolment), previous.as_deref())?);
        }
    }
    if changed {
        let previous = accepted.map(|snapshot| snapshot.bytes.as_slice());
        writes.push(prepare(root.join(SNAPSHOT), &snapshot.bytes, previous)?);
    }
    let path = root.join(STATUS);
    // The record is published last, so it never needs a rollback copy. Validate the
    // destination's type and owner even when the previous JSON needs recovery.
    if present(&path).map_err(|error| error.to_string())? {
        fs::symlink_metadata(&path)
            .and_then(|info| check_regular(&info))
            .map_err(|error| format!("could not update {}: {error}", path.display()))?;
    }
    writes.push(prepare(path, &json_line(status), None)?);
    publish(writes)
}

fn identity_mode(path: &Path) -> (&'static str, &'static str, Option<String>) {
    let bytes = match read_existing(path, MAX_MODE) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return ("legacy", "default", None),
        Err(error) => {
            return (
                "legacy",
                "invalid",
                Some(format!("could not read identity mode: {error}")),
            )
        }
    };
    match serde_json::from_slice::<Value>(&bytes).map(|value| value["mode"].clone()) {
        Ok(mode) if mode == "legacy" => ("legacy", "valid", None),
        Ok(mode) if mode == "shadow" => ("shadow", "valid", None),
        Ok(mode) if mode == "roster" => (
            "legacy",
            "invalid",
            Some("roster authority is disabled during shadow rollout".into()),
        ),
        Ok(_) => ("legacy", "invalid", Some("identity mode is invalid".into())),
        Err(_) => (
            "legacy",
            "invalid",
            Some("identity mode is not valid JSON".into()),
        ),
    }
}

/// Read roster health for the selected home without modifying local state or calling Ostrom.
pub fn roster_status(home: &Path) -> Result<Value, String> {
    Ok(status_at(
        &state_root(home, false)?,
        &t3_home(home),
        OffsetDateTime::now_utc(),
    ))
}

fn status_at(root: &Path, t3_home: &Path, now: OffsetDateTime) -> Value {
    let safe = check_directories(root);
    let (record, record_state) = if safe.is_ok() {
        read_record(&root.join(STATUS))
    } else {
        (Record::default(), State::Invalid)
    };
    let (mode, mode_state, mode_error) = if safe.is_ok() {
        identity_mode(&root.join(MODE))
    } else {
        (
            "legacy",
            "invalid",
            Some("unsafe roster state directory".into()),
        )
    };
    let mut roster = None;
    let roster_state = match safe.and_then(|()| read_existing(&root.join(SNAPSHOT), MAX_SNAPSHOT)) {
        Ok(Some(bytes)) => {
            roster = Snapshot::decode(bytes).ok();
            match &roster {
                Some(snapshot)
                    if record
                        .generation()
                        .is_none_or(|last| snapshot.generation() >= last) =>
                {
                    State::Valid
                }
                _ => State::Invalid,
            }
        }
        Ok(None) => State::Missing,
        Err(_) => State::Invalid,
    };
    let mut snapshot_report = json!({"state": roster_state.label()});
    let mut warning = None;
    if let Some(snapshot) = &roster {
        snapshot_report["generation"] = json!(snapshot.generation());
        warning = match environment_id(t3_home) {
            Some(environment) => enrolments(snapshot, Some(&environment)).2,
            None => Some("local T3 environment identity is missing".into()),
        };
    }
    let stale = record
        .synced_at
        .as_deref()
        .and_then(parse_status_date)
        .is_none_or(|last| now - last > time::Duration::hours(24));
    let mut result = json!({
        "roster_root": root.to_string_lossy(),
        "identity_mode": mode,
        "identity_mode_state": mode_state,
        "roster": snapshot_report,
        "roster_sync_status_state": record_state.label(),
        "roster_last_success_at": record.synced_at,
        "roster_last_attempt_at": record.last_attempt_at,
        "roster_last_failure": record.last_failure,
        "roster_stale": stale,
        "roster_enrolment_warning": warning,
        "roster_shadow": shadow_status(root),
    });
    if let Some(error) = mode_error {
        result["identity_mode_error"] = json!(error);
    }
    if roster_state == State::Invalid {
        result["roster_recovery"] = json!(ROSTER_RECOVERY);
    } else if roster.is_none() && record.generation_unknown(record_state) {
        result["roster_recovery"] = json!(STATUS_RECOVERY);
    }
    result
}

fn shadow_status(root: &Path) -> Value {
    fn counts() -> Value {
        json!({"agreements": 0, "disagreements": 0, "unavailable": 0})
    }
    fn grouped() -> Value {
        let mut value = counts();
        value["by_lane_generation"] = json!({});
        value
    }
    fn increment(group: &mut Value, key: &str, outcome: &str) {
        group[outcome] = json!(group[outcome].as_u64().unwrap_or(0) + 1);
        let by_key = group["by_lane_generation"]
            .as_object_mut()
            .expect("initialized group");
        let entry = by_key.entry(key).or_insert_with(counts);
        entry[outcome] = json!(entry[outcome].as_u64().unwrap_or(0) + 1);
    }
    let mut result = grouped();
    result["by_field"] = json!({
        "caller_role": grouped(), "chief_footer": grouped(), "unclassified": grouped(),
    });
    result["observation"] = json!({
        "state": "unverified", "reason": "no independent count of expected comparisons",
    });
    let mut coverage = json!({
        "state": "missing", "file_bytes": 0, "from_byte": 0, "to_byte": 0,
        "invalid_rows": 0, "capped": false, "writer_locked": false,
    });
    let read = (|| -> io::Result<()> {
        check_directories(root)?;
        let locked = present(&root.join("roster-shadow.jsonl.lock"))?;
        coverage["writer_locked"] = json!(locked);
        let mut file = open_regular(&root.join("roster-shadow.jsonl"))?;
        let size = file.metadata()?.len();
        let capped = size >= SHADOW_STOP;
        let start = size.saturating_sub(MAX_SHADOW);
        coverage["file_bytes"] = json!(size);
        coverage["capped"] = json!(capped);
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = vec![0; (size - start) as usize];
        file.read_exact(&mut bytes)?;
        // Discard a leading partial line and the final unfinished write.
        let end = bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |index| index + 1);
        let first = if start > 0 && end > 0 {
            bytes.iter().position(|byte| *byte == b'\n').unwrap() + 1
        } else {
            0
        };
        coverage["from_byte"] = json!(start + first as u64);
        coverage["to_byte"] = json!(start + end as u64);
        let mut invalid = 0;
        for line in bytes[first..end].split_inclusive(|byte| *byte == b'\n') {
            let entry: Value = match serde_json::from_slice(line) {
                Ok(value) => value,
                Err(_) => {
                    invalid += 1;
                    continue;
                }
            };
            let (Some(lane), Some(generation), Some(unavailable), Some(agreement)) = (
                entry["lane"].as_str().filter(|id| lane_id(id)),
                entry
                    .get("generation")
                    .filter(|v| v.is_null() || safe_generation(v).is_some()),
                entry["unavailable"].as_bool(),
                entry["agreement"].as_bool(),
            ) else {
                invalid += 1;
                continue;
            };
            let field = match entry["field"].as_str() {
                Some("caller_role") => "caller_role",
                Some("chief_footer") => "chief_footer",
                _ => "unclassified",
            };
            let outcome = if unavailable {
                "unavailable"
            } else if agreement {
                "agreements"
            } else {
                "disagreements"
            };
            let generation =
                safe_generation(generation).map_or_else(|| "null".into(), |id| id.to_string());
            let key = format!("{lane}@{generation}");
            increment(&mut result, &key, outcome);
            increment(&mut result["by_field"][field], &key, outcome);
        }
        coverage["invalid_rows"] = json!(invalid);
        coverage["state"] =
            json!(
                if capped || locked || start > 0 || end != bytes.len() || invalid > 0 {
                    "partial"
                } else {
                    "complete"
                }
            );
        Ok(())
    })();
    if let Err(error) = read {
        if error.kind() != io::ErrorKind::NotFound {
            coverage["state"] = json!("error");
            result["error"] = json!(error.to_string());
        } else if coverage["writer_locked"] == true {
            coverage["state"] = json!("partial");
        }
    }
    result["log_byte_coverage"] = coverage;
    result
}

#[cfg(not(windows))]
fn ostrom_command() -> Result<Command, String> {
    Ok(Command::new("ostrom"))
}

#[cfg(windows)]
fn ostrom_command() -> Result<Command, String> {
    use std::ffi::OsStr;

    let extensions = env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
    let extensions: Vec<_> = extensions
        .split(';')
        .map(str::to_ascii_lowercase)
        .filter(|ext| matches!(ext.as_str(), ".com" | ".exe" | ".bat" | ".cmd"))
        .collect();
    let search = env::var_os("PATH").unwrap_or_default();
    let directories: Vec<_> = env::split_paths(&search).collect();
    let launcher = directories
        .iter()
        .flat_map(|dir| {
            extensions
                .iter()
                .map(move |ext| dir.join(format!("ostrom{ext}")))
        })
        .find(|file| file.is_file())
        .ok_or("ostrom executable is missing from PATH")?;
    let launcher = absolute(&launcher)?;
    match launcher.extension().and_then(OsStr::to_str) {
        Some("cmd" | "bat") => {}
        _ => return Ok(Command::new(launcher)),
    }

    let invalid = "ostrom batch launcher is not a usable npm Node shim; install the Ostrom npm CLI or put an ostrom.exe on PATH";
    let launcher = fs::canonicalize(launcher).map_err(|_| invalid)?;
    let bytes = read_bounded(&launcher, MAX_MODE).map_err(|_| invalid)?;
    let shim = std::str::from_utf8(&bytes).map_err(|_| invalid)?;
    let target = npm_shim_target(shim).ok_or(invalid)?;
    let parent = launcher.parent().ok_or(invalid)?;
    let script = parent.join(target);
    if !script.is_file() {
        return Err(invalid.into());
    }
    let node = std::iter::once(parent.join("node.exe"))
        .chain(directories.iter().map(|dir| dir.join("node.exe")))
        .find(|file| file.is_file())
        .ok_or("node.exe for the Ostrom npm shim is missing from PATH")?;
    let mut command = Command::new(absolute(&node)?);
    command.arg(script);
    Ok(command)
}

#[cfg(any(windows, test))]
fn npm_shim_target(shim: &str) -> Option<String> {
    let shim = shim.replace("\r\n", "\n");
    let shim = shim.strip_suffix('\n').unwrap_or(&shim);
    let marker = "\"%dp0%\\";
    let (_, target) = shim.rsplit_once(marker)?;
    let target = target.strip_suffix("\" %*")?;
    if target.is_empty()
        || target.starts_with(['/', '\\'])
        || target
            .chars()
            .any(|ch| matches!(ch, '"' | '%' | '!' | '^' | ':') || ch.is_control())
    {
        return None;
    }
    let prefix = concat!(
        "@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n\n",
        "IF EXIST \"%dp0%\\node.exe\" (\n  SET \"_prog=%dp0%\\node.exe\"\n) ELSE (\n  SET \"_prog=node\"",
    );
    let dispatch = "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ";
    let args = format!("\"%_prog%\"  {marker}{target}\" %*");
    let pathext = "PATHEXT=%PATHEXT:;.JS;=;%";
    let current = format!("{prefix}\n)\n\n{dispatch}set {pathext} & {args}");
    let previous = format!("{prefix}\n  SET {pathext}\n)\n\n{dispatch}{args}");
    (shim == current || shim == previous).then(|| target.to_owned())
}

fn run_snapshot(
    mut command: Command,
    timeout: Duration,
    cancelled: impl Fn() -> bool,
) -> Result<Response, String> {
    if cancelled() {
        return Err("ostrom snapshot cancelled".into());
    }
    let started = Instant::now();
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(windows)]
    let job = windows::Job::new().map_err(snapshot_io_error)?;
    let child = command.spawn().map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            "ostrom executable is missing from PATH".into()
        } else {
            snapshot_io_error(error)
        }
    })?;
    let mut process = SnapshotProcess {
        child,
        complete: false,
        #[cfg(windows)]
        job,
    };
    #[cfg(windows)]
    if let Err(error) = process.job.assign(&process.child) {
        // A native executable can exit before its handle can be assigned to the job.
        if process
            .child
            .try_wait()
            .map_err(snapshot_io_error)?
            .is_none()
        {
            return Err(snapshot_io_error(error));
        }
    }

    let mut stdout = process.child.stdout.take().expect("piped stdout");
    let mut stderr = process.child.stderr.take().expect("piped stderr");
    prepare_pipe(&stdout)
        .and_then(|()| prepare_pipe(&stderr))
        .map_err(snapshot_io_error)?;
    let mut bytes = Vec::new();
    let mut error_bytes = 0;
    let mut buffer = [0; 8192];
    let mut stdout_ended = false;
    let mut stderr_ended = false;
    loop {
        if cancelled() {
            return Err("ostrom snapshot cancelled".into());
        }
        if started.elapsed() >= timeout {
            return Err("ostrom snapshot timed out".into());
        }

        if !stdout_ended {
            match pipe_read(&mut stdout, &mut buffer).map_err(snapshot_io_error)? {
                Some(0) => stdout_ended = true,
                Some(count) => {
                    if bytes.len() + count > MAX_SNAPSHOT {
                        return Err("snapshot exceeds the 40 KB limit".into());
                    }
                    bytes.extend_from_slice(&buffer[..count]);
                }
                None => {}
            }
        }
        if !stderr_ended {
            match pipe_read(&mut stderr, &mut buffer).map_err(snapshot_io_error)? {
                Some(0) => stderr_ended = true,
                Some(count) => {
                    error_bytes += count;
                    if error_bytes > MAX_SNAPSHOT + 1 {
                        return Err("ostrom snapshot stderr exceeds the output limit".into());
                    }
                }
                None => {}
            }
        }
        if stdout_ended && stderr_ended {
            if let Some(status) = process.child.try_wait().map_err(snapshot_io_error)? {
                process.complete = true;
                return Ok(Response {
                    code: exit_code(status)?,
                    stdout: bytes,
                });
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn snapshot_io_error(error: io::Error) -> String {
    format!("ostrom snapshot failed: {}", error.kind())
}

fn exit_code(status: ExitStatus) -> Result<i32, String> {
    status.code().ok_or_else(|| {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            if let Some(signal) = status.signal() {
                return format!("ostrom snapshot terminated by signal {signal}");
            }
        }
        "ostrom snapshot terminated without an exit code".into()
    })
}

struct SnapshotProcess {
    child: Child,
    complete: bool,
    #[cfg(windows)]
    job: windows::Job,
}

impl Drop for SnapshotProcess {
    fn drop(&mut self) {
        if !self.complete {
            #[cfg(unix)]
            // SAFETY: the subprocess is the leader of the group created above.
            unsafe {
                libc::kill(-(self.child.id() as libc::pid_t), libc::SIGKILL);
            }
            #[cfg(windows)]
            self.job.terminate();
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[cfg(unix)]
fn prepare_pipe(pipe: &impl std::os::fd::AsRawFd) -> io::Result<()> {
    let fd = pipe.as_raw_fd();
    // SAFETY: fd is an open pipe owned by the caller, and fcntl uses integer flags.
    let result = unsafe {
        let current = libc::fcntl(fd, libc::F_GETFL);
        if current == -1 {
            current
        } else {
            libc::fcntl(fd, libc::F_SETFL, current | libc::O_NONBLOCK)
        }
    };
    if result == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(unix)]
fn pipe_read(pipe: &mut impl Read, bytes: &mut [u8]) -> io::Result<Option<usize>> {
    match pipe.read(bytes) {
        Ok(count) => Ok(Some(count)),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
fn prepare_pipe(_: &impl std::os::windows::io::AsRawHandle) -> io::Result<()> {
    Ok(())
}

#[cfg(windows)]
use windows::pipe_read;

#[cfg(unix)]
struct Cancellation(Vec<(libc::c_int, libc::sigaction)>);

#[cfg(unix)]
static CANCELLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(unix)]
impl Cancellation {
    fn install() -> io::Result<Self> {
        use std::sync::atomic::Ordering;
        extern "C" fn cancel(_: libc::c_int) {
            CANCELLED.store(true, Ordering::Relaxed);
        }
        CANCELLED.store(false, Ordering::Relaxed);
        let mut guard = Self(Vec::new());
        // SAFETY: sigaction copies initialized signal actions and writes the old actions.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            libc::sigemptyset(&mut action.sa_mask);
            action.sa_sigaction = cancel as *const () as libc::sighandler_t;
            for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
                let mut old = std::mem::zeroed();
                if libc::sigaction(signal, &action, &mut old) != 0 {
                    return Err(io::Error::last_os_error());
                }
                guard.0.push((signal, old));
            }
        }
        Ok(guard)
    }

    fn requested(&self) -> bool {
        CANCELLED.load(std::sync::atomic::Ordering::Relaxed)
    }
}

#[cfg(unix)]
impl Drop for Cancellation {
    fn drop(&mut self) {
        for (signal, old) in &self.0 {
            // SAFETY: these are the previous actions returned by sigaction.
            unsafe {
                libc::sigaction(*signal, old, std::ptr::null_mut());
            }
        }
    }
}

#[cfg(windows)]
struct Cancellation;

#[cfg(windows)]
impl Cancellation {
    fn install() -> io::Result<Self> {
        Ok(Self)
    }

    // On console cancellation, process exit closes the job handle and kills the subprocess tree.
    fn requested(&self) -> bool {
        false
    }
}

#[cfg(windows)]
mod windows {
    use super::{io, Child, Read};
    use std::ffi::c_void;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::ptr::null_mut;

    #[repr(C)]
    struct BasicLimit {
        process_time: i64,
        job_time: i64,
        flags: u32,
        min_working_set: usize,
        max_working_set: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct ExtendedLimit {
        basic: BasicLimit,
        io_counters: [u64; 6],
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory: usize,
        peak_job_memory: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> RawHandle;
        fn SetInformationJobObject(
            job: RawHandle,
            class: i32,
            info: *const c_void,
            size: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: RawHandle, child: RawHandle) -> i32;
        fn TerminateJobObject(job: RawHandle, code: u32) -> i32;
        fn PeekNamedPipe(
            pipe: RawHandle,
            buffer: *mut c_void,
            size: u32,
            read: *mut u32,
            available: *mut u32,
            left: *mut u32,
        ) -> i32;
    }

    pub(super) struct Job(OwnedHandle);

    impl Job {
        pub(super) fn new() -> io::Result<Self> {
            // SAFETY: CreateJobObjectW returns a new owned handle, or NULL on error.
            let raw = unsafe { CreateJobObjectW(null_mut(), std::ptr::null()) };
            if raw.is_null() {
                return Err(io::Error::last_os_error());
            }
            let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
            // All fields are integer fields. Zero disables the remaining limits.
            let mut limit: ExtendedLimit = unsafe { std::mem::zeroed() };
            limit.basic.flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                                        // SAFETY: class 9 takes a JOBOBJECT_EXTENDED_LIMIT_INFORMATION payload.
            let set = unsafe {
                SetInformationJobObject(
                    raw,
                    9,
                    (&limit as *const ExtendedLimit).cast(),
                    std::mem::size_of::<ExtendedLimit>() as u32,
                )
            };
            if set == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(handle))
        }

        pub(super) fn assign(&self, child: &Child) -> io::Result<()> {
            // SAFETY: the job and subprocess handles are live for the call.
            if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) }
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub(super) fn terminate(&self) {
            // SAFETY: the job handle is owned by self.
            unsafe {
                TerminateJobObject(self.0.as_raw_handle(), 1);
            }
        }
    }

    pub(super) fn pipe_read(
        pipe: &mut (impl Read + AsRawHandle),
        buffer: &mut [u8],
    ) -> io::Result<Option<usize>> {
        let mut available = 0;
        // SAFETY: available is a writable DWORD, and no other output is requested.
        let result = unsafe {
            PeekNamedPipe(
                pipe.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        };
        if result == 0 {
            let error = io::Error::last_os_error();
            return match error.raw_os_error() {
                Some(109 | 233) => Ok(Some(0)), // ERROR_BROKEN_PIPE / ERROR_PIPE_NOT_CONNECTED
                _ => Err(error),
            };
        }
        if available == 0 {
            return Ok(None);
        }
        let count = (available as usize).min(buffer.len());
        pipe.read(&mut buffer[..count]).map(Some)
    }
}
