//! Admission and execution of registered jobs under systemd.

use super::{status_code, thermal, valid_job_id};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::Value;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use time::OffsetDateTime;

fn valid_skill_name(s: &str) -> bool {
    !s.is_empty()
        && (s.as_bytes()[0].is_ascii_lowercase() || s.as_bytes()[0].is_ascii_digit())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn short_host() -> String {
    let mut hostname = [0u8; 256];
    if unsafe { libc::gethostname(hostname.as_mut_ptr().cast(), hostname.len()) } != 0 {
        return String::new();
    }
    let end = hostname
        .iter()
        .position(|b| *b == 0 || *b == b'.')
        .unwrap_or(hostname.len());
    String::from_utf8_lossy(&hostname[..end]).into_owned()
}

fn valid_host(s: &str) -> bool {
    s.len() <= 63 && valid_skill_name(s)
}

fn valid_text(s: &str) -> bool {
    !s.contains('\0')
}

struct Job {
    raw: Value,
    id: String,
    host: String,
    parent: String,
    cwd: PathBuf,
    argv: Vec<String>,
    quota: u64,
    timeout: u64,
    expires: i64,
}

fn parse_job(v: &Value) -> Option<Job> {
    let id = v.get("id")?.as_str()?.to_owned();
    let host = v.get("host")?.as_str()?.to_owned();
    let parent = v.get("parent_thread")?.as_str()?.to_owned();
    let cwd_text = v.get("cwd")?.as_str()?;
    let cwd = PathBuf::from(cwd_text);
    let argv = v
        .get("argv")?
        .as_array()?
        .iter()
        .map(|x| x.as_str().map(str::to_owned))
        .collect::<Option<Vec<_>>>()?;
    let quota = v.get("cpu_quota_percent")?.as_u64()?;
    let timeout = v.get("timeout_s")?.as_u64()?;
    let expires_s = v.get("expires_at")?.as_str()?;
    if !valid_job_id(&id)
        || !valid_host(&host)
        || parent.is_empty()
        || parent.chars().any(char::is_whitespace)
        || !valid_text(cwd_text)
        || !cwd.is_absolute()
        || argv.is_empty()
        || !Path::new(&argv[0]).is_absolute()
        || argv.iter().any(|s| !valid_text(s))
        || quota == 0
        || quota > 100
        || !(1..=9_007_199_254_740_991).contains(&timeout)
    {
        return None;
    }
    let date_bytes = expires_s.as_bytes();
    if date_bytes.len() != 20
        || date_bytes[4] != b'-'
        || date_bytes[7] != b'-'
        || date_bytes[10] != b'T'
        || date_bytes[13] != b':'
        || date_bytes[16] != b':'
        || &date_bytes[17..19] == b"60"
        || date_bytes[19] != b'Z'
        || date_bytes
            .iter()
            .enumerate()
            .any(|(i, b)| ![4, 7, 10, 13, 16, 19].contains(&i) && !b.is_ascii_digit())
    {
        return None;
    }
    let expires =
        OffsetDateTime::parse(expires_s, &time::format_description::well_known::Rfc3339).ok()?;
    Some(Job {
        raw: v.clone(),
        id,
        host,
        parent,
        cwd,
        argv,
        quota,
        timeout,
        expires: expires.unix_timestamp(),
    })
}

fn state_dir(home: &Path) -> PathBuf {
    home.join(".local/state/agent-workbench")
}

const NO_ACTIVE_JOB: &str = "no active job for this host and T3 Worker";
const INVALID_THERMAL_HOSTS: &str = "missing or invalid policy.one_shot_thermal_hosts in workers.json; confirm host enrollment in workers.yml and run awb install before retrying";
const CGROUP_REQUIRED: &str =
    "registered job requires an enforced systemd cgroup v2 quota and Nice=19";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Phase {
    Plain,
    Thermal,
    AfterThermal,
}

impl Phase {
    fn flag(self) -> &'static str {
        match self {
            Self::Plain => "--plain",
            Self::Thermal => "--thermal",
            Self::AfterThermal => "--after-thermal",
        }
    }
}

impl Job {
    fn active_on(&self, host: &str) -> bool {
        self.host == host && self.expires > OffsetDateTime::now_utc().unix_timestamp()
    }

    fn unit(&self) -> String {
        format!("awb-once-{}.service", self.id)
    }

    fn claim(&self, home: &Path) -> PathBuf {
        state_dir(home).join("one-shot-claims").join(&self.id)
    }
}

pub(super) fn run_registered_job(id: &str, home: &Path) -> i32 {
    report(launch_registered_job(id, home))
}

pub(super) fn hook_job_admitted(id: &str, home: &Path, workers: &Path) -> bool {
    let Ok(home) = selected_home(home) else {
        return false;
    };
    read_config(workers, &home)
        .ok()
        .flatten()
        .is_some_and(|bundle| admitted_job(&bundle, id).is_some())
}

fn admitted_job(bundle: &Value, id: &str) -> Option<Job> {
    registered_job(&bundle["base"]["policy"], id)
        .and_then(parse_job)
        .filter(|job| job.active_on(&short_host()) && authorized_thread(job, bundle))
}

fn launch_registered_job(id: &str, home: &Path) -> Result<i32, String> {
    let home = selected_home(home)?;
    check_legacy_config(&home)?;

    let bundle = read_workers(&home)?;
    let policy = &bundle["base"]["policy"];
    let job = admitted_job(&bundle, id).ok_or(NO_ACTIVE_JOB)?;
    let phase = if thermal_required(policy, &job.host)? {
        Phase::Thermal
    } else {
        Phase::Plain
    };
    let exe = current_exe()?;
    let encoded = URL_SAFE_NO_PAD.encode(job.raw.to_string());

    let mut cmd = Command::new("/usr/bin/systemd-run");
    cmd.args([
        "--user",
        "--wait",
        "--pipe",
        "--collect",
        "--expand-environment=no",
    ])
    .arg(format!("--unit={}", job.unit()))
    .arg("--service-type=oneshot")
    .arg(format!("--property=CPUQuota={}%", job.quota))
    .arg("--property=Nice=19")
    .arg(format!("--property=TimeoutStartSec={}s", job.timeout))
    .args([
        "--property=TimeoutStartFailureMode=kill",
        "--property=TimeoutStopSec=2s",
        "--property=KillMode=control-group",
        "--property=Restart=no",
        "--",
    ])
    .arg(exe)
    .args(internal_args(&home, phase, &encoded))
    .stdin(Stdio::null())
    .stdout(Stdio::inherit())
    .stderr(Stdio::inherit());

    claim_before_launch(&job.claim(&home), &home, phase == Phase::Thermal)?;
    cmd.status()
        .map(status_code)
        .map_err(|_| "systemd job failed to start or the foreground waiter was interrupted".into())
}

fn internal_args<'a>(home: &'a Path, phase: Phase, encoded: &'a str) -> [&'a OsStr; 6] {
    [
        OsStr::new("ops"),
        OsStr::new("--home"),
        home.as_os_str(),
        OsStr::new("run-once-internal"),
        OsStr::new(phase.flag()),
        OsStr::new(encoded),
    ]
}

fn current_exe() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|_| "cannot locate awb executable".into())
}

fn report(result: Result<i32, String>) -> i32 {
    match result {
        Ok(status) => status,
        Err(error) => {
            eprintln!("awb ops run-once: {error}");
            1
        }
    }
}

fn parse_internal(args: &[String]) -> Result<(Phase, &str, Job), &'static str> {
    let [flag, encoded] = args else {
        return Err("invalid internal arguments");
    };
    let phase = match flag.as_str() {
        "--plain" => Phase::Plain,
        "--thermal" => Phase::Thermal,
        "--after-thermal" => Phase::AfterThermal,
        _ => return Err("invalid internal arguments"),
    };
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| "invalid registered job encoding")?;
    let raw = serde_json::from_slice(&bytes).map_err(|_| "invalid registered job encoding")?;
    let job = parse_job(&raw).ok_or("registered job is invalid")?;
    Ok((phase, encoded, job))
}

pub(super) fn run_internal(args: &[String], home: &Path) -> i32 {
    report(execute_in_unit(args, home))
}

fn execute_in_unit(args: &[String], home: &Path) -> Result<i32, String> {
    let (phase, encoded, job) = parse_internal(args)?;
    let home = selected_home(home)?;
    if !job.active_on(&short_host()) {
        return Err("registered job is invalid, expired, or for a different host".into());
    }
    if !in_job_cgroup(&job) {
        return Err(CGROUP_REQUIRED.into());
    }
    check_legacy_config(&home)?;
    validate_registration(&read_workers(&home)?, &job, phase)?;

    let claim = job.claim(&home);
    if phase == Phase::Thermal {
        // The child repeats validation and makes the claim after thermal admission.
        let exe = current_exe()?;
        let mut argv = vec![exe.as_os_str()];
        argv.extend(internal_args(&home, Phase::AfterThermal, encoded));
        return Ok(thermal::gate(&home, job.timeout, &argv, Some(&job.cwd)));
    }

    claim_before_exec(&claim, &home, phase)?;
    let error = Command::new(&job.argv[0])
        .args(&job.argv[1..])
        .current_dir(&job.cwd)
        .env("HOME", &home)
        .env_remove("THERMAL_SYSFS")
        .env_remove("THERMAL_SETTLE_SECONDS")
        .exec();
    Err(format!("cannot execute registered job: {error}"))
}

fn validate_registration(bundle: &Value, job: &Job, phase: Phase) -> Result<(), String> {
    let policy = &bundle["base"]["policy"];
    if registered_job(policy, &job.id) != Some(&job.raw)
        || thermal_required(policy, &job.host)? != (phase != Phase::Plain)
    {
        return Err("registered job is no longer authorized".into());
    }
    Ok(())
}

fn registered_job<'a>(policy: &'a Value, id: &str) -> Option<&'a Value> {
    let mut entries = policy["one_shot_jobs"]
        .as_array()?
        .iter()
        .filter(|entry| entry["id"].as_str() == Some(id));
    let job = entries.next()?;
    entries.next().is_none().then_some(job)
}

fn thermal_required(policy: &Value, host: &str) -> Result<bool, &'static str> {
    let hosts = policy["one_shot_thermal_hosts"]
        .as_array()
        .filter(|hosts| {
            hosts
                .iter()
                .all(|name| name.as_str().is_some_and(valid_host))
        })
        .ok_or(INVALID_THERMAL_HOSTS)?;
    Ok(hosts.iter().any(|name| name.as_str() == Some(host)))
}

fn in_job_cgroup(job: &Job) -> bool {
    let Ok(groups) = fs::read_to_string("/proc/self/cgroup") else {
        return false;
    };
    let priority = unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };
    let unit = job.unit();
    let Some(path) = unit_cpu_max(&groups, &unit, priority) else {
        return false;
    };
    fs::read_to_string(path).is_ok_and(|cpu_max| quota_enforced(&cpu_max, job.quota))
}

fn unit_cpu_max(groups: &str, unit: &str, priority: i32) -> Option<PathBuf> {
    let path = Path::new(groups.lines().find_map(|line| line.strip_prefix("0::/"))?);
    if priority != 19
        || path.file_name() != Some(OsStr::new(unit))
        || !path
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return None;
    }
    Some(Path::new("/sys/fs/cgroup").join(path).join("cpu.max"))
}

fn quota_enforced(cpu_max: &str, percent: u64) -> bool {
    let mut fields = cpu_max.split_whitespace();
    let (Some(quota), Some(period), None) = (fields.next(), fields.next(), fields.next()) else {
        return false;
    };
    if ![quota, period]
        .iter()
        .all(|field| field.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return false;
    }
    match (quota.parse::<u64>(), period.parse::<u64>()) {
        (Ok(quota), Ok(period)) if quota > 0 && period > 0 => {
            u128::from(quota) * 100 <= u128::from(percent) * u128::from(period)
        }
        _ => false,
    }
}

fn claim_before_launch(path: &Path, home: &Path, gated: bool) -> Result<(), &'static str> {
    if !gated {
        return claim_job(path, home);
    }
    if claim_exists(path, home)? {
        return Err("job already claimed");
    }
    Ok(())
}

fn claim_before_exec(path: &Path, home: &Path, phase: Phase) -> Result<(), &'static str> {
    match phase {
        Phase::Plain if claim_exists(path, home)? => Ok(()),
        Phase::Plain => Err("plain job was not claimed before launch"),
        Phase::AfterThermal => claim_job(path, home),
        Phase::Thermal => Err("thermal admission has not finished"),
    }
}

fn claim_exists(path: &Path, home: &Path) -> Result<bool, &'static str> {
    inspect_parents(path, home).map_err(|_| "unsafe claim path")?;
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && owned(&meta) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        _ => Err("unsafe claim path"),
    }
}

fn claim_job(path: &Path, home: &Path) -> Result<(), &'static str> {
    inspect_parents(path, home).map_err(|_| "unsafe claim path")?;
    let parent = path.parent().ok_or("unsafe claim path")?;
    let relative = parent.strip_prefix(home).map_err(|_| "unsafe claim path")?;
    let mut current = home.to_path_buf();
    for part in relative.components() {
        current.push(part);
        match fs::DirBuilder::new().mode(0o700).create(&current) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                if !fs::symlink_metadata(&current).is_ok_and(|meta| meta.is_dir() && owned(&meta)) {
                    return Err("unsafe claim path");
                }
            }
            Err(_) => return Err("could not create claim directory"),
        }
    }
    fs::DirBuilder::new()
        .mode(0o700)
        .create(path)
        .map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                "job already claimed"
            } else {
                "could not claim job"
            }
        })
}

fn selected_home(home: &Path) -> Result<PathBuf, &'static str> {
    let absolute = std::path::absolute(home).map_err(|_| "selected home is unavailable")?;
    // Match path.resolve without following symlinks before checking ownership.
    let mut home = PathBuf::new();
    for part in absolute.components() {
        if part == Component::ParentDir {
            home.pop();
        } else {
            home.push(part);
        }
    }
    if home.to_str().is_none()
        || !fs::symlink_metadata(&home).is_ok_and(|meta| meta.is_dir() && owned(&meta))
    {
        return Err("selected home is unavailable");
    }
    inspect_parents(&home, &home).map_err(|_| "selected home has an unsafe ancestor")?;
    Ok(home)
}

fn owned(meta: &fs::Metadata) -> bool {
    meta.uid() == unsafe { libc::getuid() }
}

fn inspect_parents(path: &Path, home: &Path) -> io::Result<()> {
    for parent in path.ancestors().skip(1) {
        match fs::symlink_metadata(parent) {
            Ok(meta) if meta.is_dir() && (!parent.starts_with(home) || owned(&meta)) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            _ => return Err(io::Error::other("unsafe parent directory")),
        }
    }
    Ok(())
}

const CONFIG_LIMIT: u64 = 10 * 1024 * 1024;

fn inspect_config(path: &Path, home: &Path) -> io::Result<Option<fs::Metadata>> {
    inspect_parents(path, home)?;
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && owned(&meta) && meta.len() <= CONFIG_LIMIT => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(io::Error::other("unsafe configuration file")),
    }
}

fn read_config(path: &Path, home: &Path) -> io::Result<Option<Value>> {
    let Some(metadata) = inspect_config(path, home)? else {
        return Ok(None);
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let opened = file.metadata()?;
    if (metadata.dev(), metadata.ino()) != (opened.dev(), opened.ino()) {
        return Err(io::Error::other("configuration file changed while opening"));
    }
    let mut bytes = Vec::new();
    file.take(CONFIG_LIMIT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > CONFIG_LIMIT {
        return Err(io::Error::other(
            "configuration file exceeds its size limit",
        ));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(io::Error::other)
}

fn check_legacy_config(home: &Path) -> Result<(), String> {
    let marker = state_dir(home).join("config-v3-migrated");
    if inspect_config(&marker, home)
        .map_err(|_| "unsafe migration marker path")?
        .is_some()
    {
        return Ok(());
    }

    let operator = home.join(".config/agent-workbench/operator.json");
    if let Some(config) =
        read_config(&operator, home).map_err(|_| "cannot safely read operator configuration")?
    {
        if !config.is_object()
            || config
                .get("personalSkill")
                .is_some_and(|skill| !skill.as_str().is_some_and(valid_skill_name))
        {
            return Err(
                "operator.json must contain an object with a valid personalSkill, if set".into(),
            );
        }
        if config.get("thermalHosts").is_some() {
            return Err(format!(
                "move thermalHosts from {} to policy.one_shot_thermal_hosts in workers.yml, then refresh with awb install",
                operator.display()
            ));
        }
    }
    Ok(())
}

fn read_workers(home: &Path) -> Result<Value, &'static str> {
    read_config(&state_dir(home).join("workers.json"), home)
        .ok()
        .flatten()
        .ok_or("workers.json is missing, unsafe, or invalid")
}

fn authorized_thread(job: &Job, bundle: &Value) -> bool {
    let Ok(id) = std::env::var("T3CODE_THREAD_ID") else {
        return false;
    };
    let id = id.trim();
    if id.is_empty() {
        return false;
    }
    // --home selects AWB configuration only. T3 uses its own home discovery.
    let Some(t3_home) = std::env::var_os("T3CODE_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".t3")))
    else {
        return false;
    };
    sqlite_thread(&t3_home.join("userdata/statev2.sqlite"), id)
        .is_some_and(|thread| authorized_worker(job, bundle, &thread))
}

struct Thread {
    relationship: Option<String>,
    parent: Option<String>,
    provider: Option<String>,
    model: Option<String>,
}

fn sqlite_thread(db_path: &Path, thread: &str) -> Option<Thread> {
    use rusqlite::{Connection, OpenFlags};
    let db = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.busy_timeout(std::time::Duration::from_secs(1)).ok()?;
    db.query_row(
        "SELECT json_extract(payload_json, '$.lineage.relationshipToParent'),
                json_extract(payload_json, '$.lineage.parentThreadId'),
                json_extract(payload_json, '$.providerInstanceId'),
                json_extract(payload_json, '$.modelSelection.model')
         FROM orchestration_v2_projection_threads WHERE thread_id = ?1 LIMIT 1",
        [thread],
        |row| {
            Ok(Thread {
                relationship: row.get(0)?,
                parent: row.get(1)?,
                provider: row.get(2)?,
                model: row.get(3)?,
            })
        },
    )
    .ok()
}

fn authorized_worker(job: &Job, bundle: &Value, thread: &Thread) -> bool {
    if thread.relationship.as_deref() != Some("subagent")
        || thread.parent.as_deref() != Some(job.parent.as_str())
    {
        return false;
    }
    let Some(model) = thread
        .model
        .as_deref()
        .filter(|model| !model.trim().is_empty())
    else {
        return false;
    };
    let Ok(cwd) = fs::canonicalize(&job.cwd) else {
        return false;
    };
    let Some(select) = bundle["select"].as_array() else {
        return false;
    };
    let profile = select
        .iter()
        .find(|rule| {
            rule["path"].as_str().is_some_and(|path| {
                let path = Path::new(path);
                cwd.starts_with(fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
            })
        })
        .and_then(|rule| rule["profile"].as_str())
        .or_else(|| bundle["profile"].as_str());
    let config = match profile {
        Some(name) => &bundle["profiles"][name],
        None => &bundle["base"],
    };
    let Some(tiers) = config["tiers"].as_object() else {
        return false;
    };

    let provider = thread
        .provider
        .as_deref()
        .filter(|provider| !provider.is_empty());
    let provider_tiers = tiers.values().filter(|tier| {
        tier["provider"]
            .as_str()
            .is_some_and(|name| !name.is_empty())
    });
    let tier = if provider.is_some_and(|name| {
        provider_tiers
            .clone()
            .any(|tier| tier["provider"].as_str() == Some(name))
    }) {
        provider_tiers.clone().find(|tier| {
            tier["provider"].as_str() == provider && tier["model"].as_str() == Some(model)
        })
    } else if provider.is_none()
        && provider_tiers
            .clone()
            .any(|tier| tier["model"].as_str() == Some(model))
    {
        None
    } else {
        let full = model
            .rsplit_once('[')
            .filter(|(_, suffix)| {
                suffix.ends_with(']') && !suffix[..suffix.len() - 1].contains(']')
            })
            .map_or(model, |(full, _)| full);
        let short = full.rsplit('/').next().unwrap_or(full);
        tiers
            .iter()
            .find(|(name, tier)| {
                tier["provider"].as_str().is_none_or(str::is_empty)
                    && (name.as_str() == full
                        || ["model", "claude_route"].iter().any(|key| {
                            tier[*key]
                                .as_str()
                                .is_some_and(|value| value == full || value == short)
                        }))
            })
            .map(|(_, tier)| tier)
    };
    tier.is_some_and(|tier| {
        tier.is_object()
            && tier
                .get("access")
                .is_none_or(|access| access.as_str() == Some("write"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn job_value(cwd: &Path) -> Value {
        json!({
            "id": "once-1",
            "host": "host-1",
            "parent_thread": "manager",
            "cwd": cwd,
            "argv": ["/usr/bin/true", "literal $HOME", ""],
            "cpu_quota_percent": 25,
            "timeout_s": 60,
            "expires_at": "2999-12-01T00:00:00Z"
        })
    }

    #[test]
    fn plain_job_claims_once_before_launch() {
        let temp = tempfile::tempdir().unwrap();
        let home = selected_home(temp.path()).unwrap();
        let job = parse_job(&job_value(&home)).unwrap();
        let path = job.claim(&home);

        assert!(claim_before_exec(&path, &home, Phase::Plain).is_err());
        let (first, second) = std::thread::scope(|scope| {
            let first = scope.spawn(|| claim_before_launch(&path, &home, false));
            let second = claim_before_launch(&path, &home, false);
            (first.join().unwrap(), second)
        });
        assert_ne!(first.is_ok(), second.is_ok());
        assert_eq!(first.err().or(second.err()), Some("job already claimed"));
        assert!(claim_before_exec(&path, &home, Phase::Plain).is_ok());
        assert_eq!(
            claim_before_launch(&path, &home, false),
            Err("job already claimed")
        );
    }

    #[test]
    fn thermal_refusal_leaves_the_claim_available_until_admission() {
        let temp = tempfile::tempdir().unwrap();
        let home = selected_home(temp.path()).unwrap();
        let job = parse_job(&job_value(&home)).unwrap();
        let path = job.claim(&home);

        assert!(claim_before_launch(&path, &home, true).is_ok());
        assert!(claim_before_launch(&path, &home, true).is_ok());
        assert!(!path.exists());
        assert!(claim_before_exec(&path, &home, Phase::Thermal).is_err());
        assert!(claim_before_exec(&path, &home, Phase::AfterThermal).is_ok());
        assert_eq!(
            claim_before_exec(&path, &home, Phase::AfterThermal),
            Err("job already claimed")
        );
        assert_eq!(
            claim_before_launch(&path, &home, true),
            Err("job already claimed")
        );
    }

    #[test]
    fn registration_recheck_requires_the_same_job_and_thermal_enrollment() {
        let raw = job_value(Path::new("/tmp"));
        let job = parse_job(&raw).unwrap();
        let mut bundle = json!({"base": {"policy": {
            "one_shot_jobs": [raw.clone()], "one_shot_thermal_hosts": ["host-1"]
        }}});
        assert!(validate_registration(&bundle, &job, Phase::Thermal).is_ok());
        assert!(validate_registration(&bundle, &job, Phase::AfterThermal).is_ok());
        assert!(validate_registration(&bundle, &job, Phase::Plain).is_err());
        bundle["base"]["policy"]["one_shot_thermal_hosts"] = json!([]);
        assert!(validate_registration(&bundle, &job, Phase::AfterThermal).is_err());
        assert!(validate_registration(&bundle, &job, Phase::Plain).is_ok());
        bundle["base"]["policy"]["one_shot_jobs"] = json!([raw.clone(), raw.clone()]);
        assert!(validate_registration(&bundle, &job, Phase::Plain).is_err());
        bundle["base"]["policy"]["one_shot_jobs"] = json!([raw]);
        bundle["base"]["policy"]["one_shot_jobs"][0]["argv"][1] = json!("changed");
        assert!(validate_registration(&bundle, &job, Phase::Plain).is_err());
    }

    #[test]
    fn sqlite_lineage_and_selected_worker_tier_control_admission() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = fs::canonicalize(temp.path()).unwrap();
        let db_path = cwd.join("test.sqlite");
        let db = rusqlite::Connection::open(&db_path).unwrap();
        db.execute_batch(
            "CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, payload_json TEXT);",
        ).unwrap();
        for (id, relationship, parent, provider, model) in [
            ("allowed", "subagent", "manager", "codex", "writer"),
            ("wrong-parent", "subagent", "other", "codex", "writer"),
            ("standalone", "fork", "manager", "codex", "writer"),
            ("unknown-model", "subagent", "manager", "codex", "fallback"),
            ("missing-provider", "subagent", "manager", "", "writer"),
            ("read-only", "subagent", "manager", "codex", "reader"),
            (
                "legacy",
                "subagent",
                "manager",
                "",
                "gateway/fallback[high]",
            ),
        ] {
            let payload = json!({
                "lineage": {"relationshipToParent": relationship, "parentThreadId": parent},
                "providerInstanceId": provider,
                "modelSelection": {"model": model}
            });
            db.execute(
                "INSERT INTO orchestration_v2_projection_threads VALUES (?1, ?2)",
                rusqlite::params![id, payload.to_string()],
            )
            .unwrap();
        }
        drop(db);
        let bundle = json!({
            "base": {"tiers": {}},
            "profile": null,
            "select": [{"path": cwd, "profile": "repo"}],
            "profiles": {"repo": {"tiers": {
                "write": {"provider": "codex", "model": "writer"},
                "read": {"provider": "codex", "model": "reader", "access": "read-only"},
                "legacy": {"model": "fallback"}
            }}}
        });
        let job = parse_job(&job_value(&cwd)).unwrap();
        for (id, allowed) in [
            ("allowed", true),
            ("wrong-parent", false),
            ("standalone", false),
            ("unknown-model", false),
            ("missing-provider", false),
            ("read-only", false),
            ("legacy", true),
            ("missing", false),
        ] {
            assert_eq!(
                sqlite_thread(&db_path, id)
                    .is_some_and(|thread| authorized_worker(&job, &bundle, &thread)),
                allowed,
                "{id}"
            );
        }
    }

    #[test]
    fn unit_requires_v2_matching_name_and_niceness() {
        let unit = "awb-once-once-1.service";
        let groups = "0::/user.slice/awb-once-once-1.service\n";
        assert_eq!(
            unit_cpu_max(groups, unit, 19).as_deref(),
            Some(Path::new(
                "/sys/fs/cgroup/user.slice/awb-once-once-1.service/cpu.max"
            ))
        );
        assert!(unit_cpu_max(groups, unit, 0).is_none());
        assert!(unit_cpu_max(groups, "other.service", 19).is_none());
        assert!(unit_cpu_max("1:cpu:/awb-once-once-1.service", unit, 19).is_none());
        assert!(unit_cpu_max("0::/../awb-once-once-1.service", unit, 19).is_none());
    }

    #[test]
    fn configuration_and_claims_reject_symlink_parents() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let home = selected_home(temp.path()).unwrap();
        let redirected = home.join("redirected");
        fs::create_dir(&redirected).unwrap();
        symlink(&redirected, home.join(".local")).unwrap();
        let job = parse_job(&job_value(&home)).unwrap();

        assert!(read_workers(&home).is_err());
        assert!(check_legacy_config(&home).is_err());
        assert!(claim_before_launch(&job.claim(&home), &home, false).is_err());
        assert!(claim_before_launch(&job.claim(&home), &home, true).is_err());
        assert!(redirected.read_dir().unwrap().next().is_none());
    }

    #[test]
    fn quota_requires_a_bounded_positive_quota() {
        assert!(quota_enforced("25000 100000\n", 25));
        for value in [
            "max 100000",
            "26000 100000",
            "0 100000",
            "25000 0",
            "+1 100",
            "18446744073709551616 18446744073709551616",
            "100 1000 100",
        ] {
            assert!(!quota_enforced(value, 25), "{value}");
        }
    }

    #[test]
    fn parses_only_complete_registered_jobs() {
        let mut raw = job_value(Path::new("/tmp"));
        assert!(parse_job(&raw).unwrap().active_on("host-1"));
        assert!(!parse_job(&raw).unwrap().active_on("host-2"));
        raw["expires_at"] = json!("2000-01-01T00:00:00Z");
        assert!(!parse_job(&raw).unwrap().active_on("host-1"));
        raw["expires_at"] = json!("2999-12-01T00:00:00Z");
        raw["argv"] = json!(["relative"]);
        assert!(parse_job(&raw).is_none());
    }
}
